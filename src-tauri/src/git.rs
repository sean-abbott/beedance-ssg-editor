//! Git operations against the site's own repo - separate from this app's own
//! source-controlled repo, see ensure_site_repo's doc comment.
//!
//! Sync auth is GitHub-specific by design, not host-agnostic - matches the
//! "one real provider, named boundary" pattern already used for the SSG
//! (zola.rs) and image storage (r2.rs). Two paths, chosen per push/pull call:
//! no token configured -> run plain git with no auth override, so whatever's
//! already set up on this machine (an SSH key + agent, a credential manager)
//! works exactly as it would outside this app; a configured fine-grained
//! GitHub personal access token (scoped to one repo, Contents read/write) ->
//! inject it as an HTTP Basic auth header for just that one subprocess call.
//! The header is inert for an SSH-form remote, so no URL-scheme branching is
//! needed. Unlike R2 credentials, a GitHub PAT can't be minted by one person
//! for someone else - each collaborator creates their own via GitHub's own
//! UI; this app links out to GitHub's own docs for that rather than
//! reproducing them (see pws-y8t's design notes).

use std::fs;
use std::path::Path;
use std::process::Command as StdCommand;
use std::sync::Mutex;
use std::time::Instant;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use tauri::State;

use crate::site::{config_dir, site_dir, OpenFiles, SelfWriteTracker};

/// Records that THIS app is about to change which branch is checked out, so
/// the content watcher (site.rs) can tell that apart from someone switching
/// branches from a terminal - reuses the exact same self-write-window
/// mechanism already used for file saves, keyed on .git/HEAD instead of a
/// content path.
fn mark_head_self_write(tracker: &State<SelfWriteTracker>) {
    let head_path = site_dir().join(".git").join("HEAD");
    tracker.0.lock().unwrap().insert(head_path, Instant::now());
}

/// Also marks every currently-open file as a self-write, at the same moment
/// as mark_head_self_write - a checkout can change, delete, or recreate
/// arbitrary content files that have nothing to do with .git/HEAD, and the
/// content watcher (site.rs) checks self-write per CONTENT path for those,
/// not just HEAD. Without this, any file still open in a tab when the
/// resulting filesystem events get processed reads as a genuine external
/// edit (pws-2qke) - the watcher thread reacts to real filesystem events on
/// its own independent OS thread, so it reliably wins the race against
/// whatever tab-closing cleanup the frontend does only after this command's
/// own IPC round-trip actually returns.
fn mark_open_files_self_write(tracker: &State<SelfWriteTracker>, open_files: &State<OpenFiles>) {
    let now = Instant::now();
    let mut guard = tracker.0.lock().unwrap();
    for path in open_files.0.lock().unwrap().iter() {
        guard.insert(path.clone(), now);
    }
}

/// Turns a failure to even SPAWN git (as opposed to git running and
/// returning a non-zero exit code, which is handled separately below) into
/// something a non-technical author can act on. `ErrorKind::NotFound` means
/// the OS couldn't exec a "git" process at all - either no "git" binary is
/// on PATH, or (same OS error) the subprocess's working directory itself
/// doesn't exist. The raw `e.to_string()` for either is a bare "No such file
/// or directory (os error 2)", which reads as a crash, not an instruction.
/// The frontend (describeGitError in editor-core.js) matches this exact
/// wording to add a clickable download link - keep the two in sync if this
/// changes. Any other spawn failure (permissions, etc.) still gets its real
/// OS message, just labeled.
fn describe_git_spawn_error(e: &std::io::Error) -> String {
    if e.kind() == std::io::ErrorKind::NotFound {
        "git isn't installed, or wasn't found, on this computer.".to_string()
    } else {
        format!("Couldn't run git: {e}")
    }
}

fn run_git(dir: &Path, args: &[&str]) -> Result<String, String> {
    // Checked explicitly, rather than letting a missing `dir` surface as the
    // spawn's own ENOENT: that error is identical in wording to "git itself
    // isn't installed" (see describe_git_spawn_error), which is actively
    // misleading when the real problem is this app's configured site folder
    // not existing on THIS machine - e.g. a site_dir pointer file copied over
    // from a different computer, where the path it names never existed in
    // the first place. Covers every caller of run_git, not just one call
    // site, since the underlying ambiguity is in the OS error itself.
    if !dir.is_dir() {
        return Err(format!(
            "This app is set up to use a site folder that doesn't exist on this computer: {}. \
             Use \"Change site...\" to point it at a real folder on this machine, or clone/start \
             a site from the welcome screen.",
            dir.display()
        ));
    }

    let output = StdCommand::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .map_err(|e| describe_git_spawn_error(&e))?;

    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).to_string())
    }
}

#[derive(Clone, serde::Serialize, serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GitAuthConfig {
    // A fine-grained GitHub personal access token, scoped to this one repo
    // with Contents read/write. Empty means "no override" - push/pull run
    // with no auth flags at all, relying on whatever this machine already
    // has configured (SSH key + agent, a credential manager, etc).
    pub(crate) token: String,
    // Entered manually rather than derived from the token (via GitHub's
    // /user API) or from git commit authorship - a token isn't always
    // configured (SSH-only setups), and commit authorship is explicitly not
    // trusted as a real identity elsewhere in this app (extra.authors is).
    // Used only to tell "my" open pull requests apart from everyone else's
    // in the review flow (github.rs) - never sent anywhere itself.
    pub(crate) github_username: String,
}

const GIT_AUTH_CONFIG_FILE: &str = "git-auth.json";

pub struct GitAuthConfigState(pub Mutex<GitAuthConfig>);

/// On-disk shape of git-auth.json: keyed by site path, since a PAT is
/// normally scoped to one specific repo (see GitAuthConfig's own doc
/// comment) - a single global token stopped making sense once the site
/// switcher (site.rs's known-sites list) made managing more than one site
/// a real, supported thing, not just a dev convenience. Reloaded by
/// set_site_dir on every switch, same as R2PersonalConfig below.
#[derive(serde::Serialize, serde::Deserialize, Default)]
struct GitAuthConfigBySite(std::collections::HashMap<String, GitAuthConfig>);

fn site_key() -> String {
    site_dir().to_string_lossy().to_string()
}

/// Reads this site's entry from the keyed-by-site file. A file that doesn't
/// parse as that shape at all is assumed to be the OLD flat (single-site,
/// pre-switcher) format instead - migrated by writing it back under
/// whatever site is currently active, so an existing installation's
/// already-saved token survives upgrading into this. The two shapes can't
/// be confused for each other (a flat object's string-valued fields don't
/// deserialize as this struct's map-of-objects value type), so trying the
/// new shape first and falling back is safe, not just lucky.
pub fn load_git_auth_config() -> GitAuthConfig {
    let Some(contents) = config_dir().and_then(|dir| fs::read_to_string(dir.join(GIT_AUTH_CONFIG_FILE)).ok()) else {
        return GitAuthConfig::default();
    };

    if let Ok(by_site) = serde_json::from_str::<GitAuthConfigBySite>(&contents) {
        return by_site.0.get(&site_key()).cloned().unwrap_or_default();
    }

    if let Ok(legacy) = serde_json::from_str::<GitAuthConfig>(&contents) {
        let _ = persist_git_auth_config(&legacy);
        return legacy;
    }

    GitAuthConfig::default()
}

fn persist_git_auth_config(settings: &GitAuthConfig) -> Result<(), String> {
    let dir = config_dir().ok_or_else(|| "could not resolve a config directory for this platform".to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

    let mut by_site: GitAuthConfigBySite = fs::read_to_string(dir.join(GIT_AUTH_CONFIG_FILE))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    by_site.0.insert(site_key(), settings.clone());

    let json = serde_json::to_string_pretty(&by_site).map_err(|e| e.to_string())?;
    fs::write(dir.join(GIT_AUTH_CONFIG_FILE), json).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_git_auth_config(state: State<GitAuthConfigState>) -> GitAuthConfig {
    state.0.lock().unwrap().clone()
}

#[tauri::command]
pub fn set_git_auth_config(
    token: String,
    github_username: String,
    state: State<GitAuthConfigState>,
) -> Result<(), String> {
    let settings = GitAuthConfig { token, github_username };
    *state.0.lock().unwrap() = settings.clone();
    persist_git_auth_config(&settings)
}

/// Runs git with a token's Basic-auth header injected ahead of `args` when
/// one is configured, otherwise identical to a plain `run_git`. `-c
/// http.extraHeader=...` only affects this one invocation, never touching
/// the repo's committed or global git config.
fn run_git_authed(dir: &Path, args: &[&str], auth: &GitAuthConfig) -> Result<String, String> {
    if auth.token.is_empty() {
        return run_git(dir, args);
    }
    let encoded = STANDARD.encode(format!("x-access-token:{}", auth.token));
    let header_arg = format!("http.extraHeader=Authorization: Basic {encoded}");
    let mut full_args = vec!["-c", &header_arg];
    full_args.extend_from_slice(args);
    run_git(dir, &full_args)
}

/// The site being edited is its own independent git repo, separate from this
/// app's repo - a "draft" is a branch on that repo, so cutting one must never
/// touch (or be confused with) beedance-ssg-editor's own source-controlled
/// branch. Also inits a fresh repo here if the site doesn't have one yet
/// (e.g. a brand-new site directory), so this is safe to call for either.
fn ensure_site_repo() -> Result<(), String> {
    let dir = site_dir();
    // Checks for an actual commit (HEAD resolves), not just a .git
    // directory existing - found the hard way: a previous run could get as
    // far as `git init` but fail on the commit step below (e.g. no
    // user.name/user.email configured anywhere on the machine, which a
    // fresh Windows git install doesn't prompt for), and since .git already
    // existed from that successful init, every later call treated the repo
    // as fully set up forever after - with HEAD permanently unresolvable,
    // producing "fatal: ambiguous argument 'HEAD'" on every single
    // subsequent git command. Re-running init/add on an already-started
    // repo is safe (git init is idempotent; add just re-stages), so this
    // also self-heals an install already stuck in that state.
    if run_git(&dir, &["rev-parse", "--verify", "HEAD"]).is_ok() {
        return Ok(());
    }
    run_git(&dir, &["init"])?;
    run_git(&dir, &["add", "."])?;
    // Explicit -c user.name/user.email, not this machine's own global git
    // config - this is a bootstrap commit the app itself is making, not
    // someone's authored content, so it shouldn't depend on (or require)
    // git identity being configured anywhere on the machine at all.
    run_git(
        &dir,
        &["-c", "user.name=beedance", "-c", "user.email=beedance@localhost", "commit", "-m", "Initial content"],
    )?;
    Ok(())
}

fn slugify(name: &str) -> String {
    name.trim()
        .to_lowercase()
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { '-' })
        .collect()
}

#[tauri::command]
pub fn git_status() -> Result<String, String> {
    ensure_site_repo()?;
    let text = run_git(&site_dir(), &["status", "--short", "."])?;
    Ok(if text.trim().is_empty() { "(clean)".to_string() } else { text })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    path: String,
    // "modified" | "added" | "deleted" | "renamed" | "untracked"
    status: String,
}

/// Parses `git status --porcelain` (a stable, script-friendly two-letter
/// status code per line) into a real list a UI can render - replacing the
/// raw status text a non-technical author has no reason to understand the
/// syntax of.
#[tauri::command]
pub fn git_changed_files() -> Result<Vec<ChangedFile>, String> {
    ensure_site_repo()?;
    let raw = run_git(&site_dir(), &["status", "--porcelain"])?;
    let mut files = Vec::new();
    for line in raw.lines() {
        if line.len() < 4 {
            continue;
        }
        let code = &line[..2];
        let rest = &line[3..];
        // A rename's path field is "old -> new", not a plain path - the new
        // path is what subsequent operations (git diff, reading the file)
        // need, since the old one no longer exists. Doesn't handle a
        // git-quoted path (one containing a literal quote/backslash/
        // non-ASCII byte under core.quotePath) - content_slug-generated
        // filenames never produce one, so this is a real but low-priority
        // gap for a file added to the site from outside this app.
        let path = if code.contains('R') {
            rest.rsplit(" -> ").next().unwrap_or(rest).to_string()
        } else {
            rest.to_string()
        };
        let status = if code == "??" {
            "untracked"
        } else if code.contains('D') {
            "deleted"
        } else if code.contains('A') {
            "added"
        } else if code.contains('R') {
            "renamed"
        } else {
            "modified"
        };
        files.push(ChangedFile { path, status: status.to_string() });
    }
    Ok(files)
}

/// A real unified diff for one changed file. An untracked (brand new) file
/// has nothing to diff against, so this just returns its raw content with a
/// note instead of reaching for a platform-specific "diff against /dev/null"
/// trick that wouldn't work on Windows.
#[tauri::command]
pub fn git_diff_for_file(path: String) -> Result<String, String> {
    ensure_site_repo()?;
    let dir = site_dir();
    let status = run_git(&dir, &["status", "--porcelain", "--", &path])?;
    if status.trim_start().starts_with("??") {
        return std::fs::read_to_string(dir.join(&path))
            .map(|content| format!("(new file)\n\n{content}"))
            .map_err(|e| e.to_string());
    }
    run_git(&dir, &["diff", "--", &path])
}

/// Discards one file's uncommitted changes - restores a tracked file to its
/// last commit, or deletes an untracked one outright (nothing committed to
/// restore to). Sean: "we're gonna need a way to revert uncommitted files" -
/// the Review changes card's diff was read-only otherwise, no way to back
/// out of an edit short of retyping it by hand. Doesn't handle an
/// already-staged rename (needs un-staging both halves of it first) - rare
/// enough in this app's own workflow (git_commit only stages right before
/// committing, so a rename shows as staged only in the narrow window
/// between those two calls) to surface as a clear error instead of building
/// that out now.
#[tauri::command]
pub fn git_discard_file(path: String, tracker: State<SelfWriteTracker>) -> Result<(), String> {
    ensure_site_repo()?;
    let dir = site_dir();
    let status = run_git(&dir, &["status", "--porcelain", "--", &path])?;
    if status.len() < 2 {
        // Already matches HEAD - nothing to discard.
        return Ok(());
    }
    let code = &status[..2];
    // Marked as a self-write before actually touching the file, same as
    // write_file - this path may be open in a tab, and discarding it is an
    // intentional in-app action, not an external edit the watcher should
    // flag (pws-2qke's same root cause: the content watcher only knows
    // self-writes it's told about).
    tracker.0.lock().unwrap().insert(dir.join(&path), Instant::now());
    if code == "??" {
        return std::fs::remove_file(dir.join(&path)).map_err(|e| e.to_string());
    }
    if code.contains('R') {
        return Err(
            "Can't discard a rename automatically - this needs someone comfortable with git to sort out directly."
                .to_string(),
        );
    }
    run_git(&dir, &["checkout", "--", &path]).map(|_| ())
}

/// Discards EVERY uncommitted change on the current branch (every file
/// git_changed_files lists), not just one - the bulk version of
/// git_discard_file above, same per-file semantics (including the same
/// "can't discard a rename automatically" refusal, which stops this partway
/// through rather than silently skipping it). Leaves the branch's own
/// commit history untouched - unlike reset_to_live, which also throws away
/// local commits not on the live branch. For "I made a mess across several
/// files and just want this branch back to its last checkpoint," not
/// "abandon this branch's whole history."
#[tauri::command]
pub fn discard_all_changes(tracker: State<SelfWriteTracker>) -> Result<(), String> {
    for file in git_changed_files()? {
        git_discard_file(file.path, tracker.clone())?;
    }
    Ok(())
}

/// Same shape as git_changed_files, but for reviewing a fully-committed
/// branch (someone else's draft) rather than the working tree - `git
/// status`/`git diff` alone would show nothing right after a clean checkout,
/// since there's nothing uncommitted; what matters here is what THIS branch
/// changed relative to the live site, which needs a real branch-to-branch
/// diff instead. `...` (not `..`) diffs against the merge-base, not main's
/// current tip directly - the PR's own changes, not also picking up
/// whatever main has done since the PR branched off.
#[tauri::command]
pub fn review_changed_files() -> Result<Vec<ChangedFile>, String> {
    ensure_site_repo()?;
    let dir = site_dir();
    let live = guess_live_branch(&dir)
        .ok_or_else(|| "Can't tell which branch is the live site (expected a local \"main\" or \"master\").".to_string())?;
    let raw = run_git(&dir, &["diff", "--name-status", &format!("{live}...HEAD")])?;
    let mut files = Vec::new();
    for line in raw.lines() {
        let mut parts = line.split('\t');
        let Some(code) = parts.next() else { continue };
        let Some(first_path) = parts.next() else { continue };
        // A rename line is "R100\told\tnew" - the new path is what a diff
        // against this specific file needs, same reasoning as
        // git_changed_files' own rename handling.
        let path = parts.next().unwrap_or(first_path).to_string();
        let status = if code.starts_with('D') {
            "deleted"
        } else if code.starts_with('A') {
            "added"
        } else if code.starts_with('R') {
            "renamed"
        } else {
            "modified"
        };
        files.push(ChangedFile { path, status: status.to_string() });
    }
    Ok(files)
}

/// A real unified diff for one file, same live-branch comparison as
/// review_changed_files (not the working tree, which is clean on a freshly
/// checked-out branch).
#[tauri::command]
pub fn review_diff_for_file(path: String) -> Result<String, String> {
    ensure_site_repo()?;
    let dir = site_dir();
    let live = guess_live_branch(&dir)
        .ok_or_else(|| "Can't tell which branch is the live site (expected a local \"main\" or \"master\").".to_string())?;
    run_git(&dir, &["diff", &format!("{live}...HEAD"), "--", &path])
}

// `author` comes from the frontend (currentAuthorName/Settings' Author
// display name), the same way content.rs's write_file/create_post take it -
// git.rs doesn't reach into content::AuthorSettingsState itself, matching
// that module's own doc comment on why (it's meant to stay the only thing
// that knows AuthorSettings exists at all). Explicit -c user.name/
// user.email, not this machine's own global git config, for the same
// reason as ensure_site_repo's bootstrap commit: a fresh install (a real
// Windows one, found the hard way) can have neither configured anywhere,
// and a real checkpoint shouldn't be blocked by that - "Please tell me who
// you are" is exactly git's own error for a missing identity, otherwise.
#[tauri::command]
pub fn git_commit(message: String, author: String) -> Result<String, String> {
    ensure_site_repo()?;
    let dir = site_dir();
    run_git(&dir, &["add", "."])?;
    let name = if author.trim().is_empty() { "beedance" } else { author.trim() };
    let user_name_arg = format!("user.name={name}");
    run_git(&dir, &["-c", &user_name_arg, "-c", "user.email=beedance@localhost", "commit", "-m", &message])
}

#[tauri::command]
pub fn current_branch() -> Result<String, String> {
    ensure_site_repo()?;
    let branch = run_git(&site_dir(), &["rev-parse", "--abbrev-ref", "HEAD"])?;
    Ok(branch.trim().to_string())
}

#[tauri::command]
pub fn start_draft(name: String, tracker: State<SelfWriteTracker>, open_files: State<OpenFiles>) -> Result<String, String> {
    ensure_site_repo()?;
    let branch = format!("draft/{}", slugify(&name));
    mark_head_self_write(&tracker);
    mark_open_files_self_write(&tracker, &open_files);
    run_git(&site_dir(), &["checkout", "-b", &branch])?;
    Ok(format!("Switched to new branch '{}'", branch))
}

/// Discards EVERYTHING on the current branch that isn't on the live
/// (main/master) branch - every uncommitted change in the working tree,
/// AND every local commit this branch has that the live branch doesn't
/// (a real `git reset --hard`, not just a working-tree discard like
/// git_discard_file). On the live branch itself, that second part is a
/// no-op (it can't have commits "ahead of itself"), so this just clears
/// uncommitted changes there - the direct fix for accidentally editing
/// straight on main and wanting to back out cleanly.
///
/// No partial/selective form of this - it's all-or-nothing by design, same
/// as what "git reset --hard" itself means; the frontend is responsible for
/// a clear, unambiguous confirmation before calling this, given it can
/// discard real commits, not just uncommitted edits.
#[tauri::command]
pub fn reset_to_live(tracker: State<SelfWriteTracker>, open_files: State<OpenFiles>) -> Result<String, String> {
    ensure_site_repo()?;
    let dir = site_dir();
    let live = guess_live_branch(&dir)
        .ok_or_else(|| "Couldn't tell which branch is the live site (no \"main\" or \"master\", and more than one branch exists).".to_string())?;
    mark_head_self_write(&tracker);
    mark_open_files_self_write(&tracker, &open_files);
    run_git(&dir, &["reset", "--hard", &live])?;
    Ok(format!("Reset to match '{live}'"))
}

fn local_branch_names(dir: &Path) -> Result<Vec<String>, String> {
    let raw = run_git(dir, &["branch", "--format=%(refname:short)"])?;
    Ok(raw.lines().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect())
}

/// Which local branch is "the live site" - the one a push eventually reaches
/// the real deployed site from. Doesn't ask the remote (that needs a network
/// round trip - see git_check_main_drift for that): "main"/"master" is the
/// overwhelming real-world convention, and a brand new site with only one
/// branch has nothing else it could mean. Anything more ambiguous than that
/// (multiple branches, neither named main/master) returns None rather than
/// guessing wrong - the UI just shows no branch as "live" in that case.
pub(crate) fn guess_live_branch(dir: &Path) -> Option<String> {
    let branches = local_branch_names(dir).ok()?;
    for candidate in ["main", "master"] {
        if branches.iter().any(|b| b == candidate) {
            return Some(candidate.to_string());
        }
    }
    if branches.len() == 1 {
        return Some(branches[0].clone());
    }
    None
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalBranch {
    name: String,
    is_current: bool,
    is_live: bool,
}

#[tauri::command]
pub fn git_list_local_branches() -> Result<Vec<LocalBranch>, String> {
    ensure_site_repo()?;
    let dir = site_dir();
    let current = run_git(&dir, &["rev-parse", "--abbrev-ref", "HEAD"])?.trim().to_string();
    let live = guess_live_branch(&dir);
    let names = local_branch_names(&dir)?;
    Ok(names
        .into_iter()
        .map(|name| {
            let is_current = name == current;
            let is_live = live.as_deref() == Some(name.as_str());
            LocalBranch { name, is_current, is_live }
        })
        .collect())
}

/// Branches that exist on the remote but have no local branch of the same
/// name yet - a real gap otherwise: a plain clone already brings down every
/// remote branch as a refs/remotes/origin/* ref (confirmed directly, not
/// assumed - a fresh clone of a 5-branch repo had all 5 as remote-tracking
/// refs immediately, no fetch needed), but nothing previously read or
/// surfaced that data - the Drafts page only ever listed LOCAL branches, so
/// a branch someone else pushed (or one pushed from a different machine)
/// was invisible here even though the information was already on disk.
#[tauri::command]
pub fn git_list_remote_branches() -> Result<Vec<String>, String> {
    ensure_site_repo()?;
    let dir = site_dir();
    let local = local_branch_names(&dir)?;
    let raw = run_git(&dir, &["branch", "-r", "--format=%(refname:short)"])?;
    let mut remote_only = Vec::new();
    for line in raw.lines() {
        let name = line.trim();
        // Split on the FIRST "/" only - a branch name can itself contain
        // one (e.g. "draft/dave"), so this isolates just the remote's own
        // name prefix, not the whole path.
        let Some((_remote, short)) = name.split_once('/') else { continue };
        // "origin/HEAD" is a symbolic ref to the remote's own default
        // branch, not a real branch of its own.
        if short.is_empty() || short == "HEAD" {
            continue;
        }
        if local.iter().any(|l| l == short) {
            continue;
        }
        remote_only.push(short.to_string());
    }
    Ok(remote_only)
}

#[tauri::command]
pub fn git_checkout_branch(
    branch: String,
    tracker: State<SelfWriteTracker>,
    open_files: State<OpenFiles>,
) -> Result<String, String> {
    ensure_site_repo()?;
    mark_head_self_write(&tracker);
    mark_open_files_self_write(&tracker, &open_files);
    run_git(&site_dir(), &["checkout", &branch])
}

/// Deletes a local draft branch outright - pws-662d.9 ("we need a way to
/// delete stale branches we're not gonna publish"), unified with pws-662d.6's
/// "Clean up this draft" rather than two separate delete mechanisms. Force
/// delete (-D, not -d) deliberately - a stale/never-published draft by
/// definition has commits `-d` would refuse to drop without force, and the
/// frontend's own confirm dialog is the actual safety gate here, not git's.
/// Refuses the currently-checked-out branch and the live branch itself as a
/// backstop - the frontend never offers either as deletable rows, but this
/// guards the command directly rather than trusting that alone.
#[tauri::command]
pub fn git_delete_local_branch(branch: String) -> Result<(), String> {
    ensure_site_repo()?;
    let dir = site_dir();
    if branch == current_branch()? {
        return Err("Can't delete the draft you're currently on - switch to another one first.".to_string());
    }
    if guess_live_branch(&dir).as_deref() == Some(branch.as_str()) {
        return Err("Can't delete the live branch.".to_string());
    }
    run_git(&dir, &["branch", "-D", &branch])?;
    Ok(())
}

/// Fetches a branch that only exists on the remote so far and checks it out
/// locally, (re)creating a local branch of the same name pointed at the
/// remote's current tip - used for the "review someone else's pull request"
/// flow (github.rs lists the PRs; this is what actually gets onto one's
/// disk), and reusable later for browsing/checking out remote branches in
/// general. Resetting with -B rather than a plain -b means reviewing the
/// same PR again after it's been pushed to always picks up its latest tip,
/// rather than erroring that the branch already exists.
#[tauri::command]
pub fn git_checkout_remote_branch(
    branch: String,
    tracker: State<SelfWriteTracker>,
    open_files: State<OpenFiles>,
    auth: State<GitAuthConfigState>,
) -> Result<String, String> {
    ensure_site_repo()?;
    let dir = site_dir();
    let cfg = auth.0.lock().unwrap().clone();
    let refspec = format!("+refs/heads/{branch}:refs/remotes/origin/{branch}");
    run_git_authed(&dir, &["fetch", "origin", &refspec], &cfg)?;
    mark_head_self_write(&tracker);
    mark_open_files_self_write(&tracker, &open_files);
    let remote_ref = format!("origin/{branch}");
    run_git(&dir, &["checkout", "-B", &branch, &remote_ref])
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MainDriftStatus {
    // None when there's no live branch to compare (no remote configured
    // yet, or which branch is "live" is genuinely ambiguous - see
    // guess_live_branch). Not an error: a brand new, not-yet-connected site
    // is a normal state.
    live_branch: Option<String>,
    has_remote: bool,
    // Only meaningful when live_branch AND has_remote are both set - counts
    // of commits your local copy of that branch has that the remote doesn't
    // (ahead) and vice versa (behind).
    ahead: u32,
    behind: u32,
}

/// Checks whether the local copy of the live/main branch has drifted from
/// its remote counterpart - run at startup and whenever the drafts dialog
/// opens, per pws-y8t's design. Deliberately doesn't attempt to resolve a
/// real divergence itself (no merge/rebase UI, no conflict resolution) -
/// that's an explicit, discussed non-goal for the foreseeable future;
/// surfacing that drift exists is enough for someone who knows git to take
/// it from there.
#[tauri::command]
pub fn git_check_main_drift(auth: State<GitAuthConfigState>) -> Result<MainDriftStatus, String> {
    ensure_site_repo()?;
    let dir = site_dir();

    let has_remote = !run_git(&dir, &["remote", "get-url", "origin"]).unwrap_or_default().trim().is_empty();
    let Some(live) = guess_live_branch(&dir) else {
        return Ok(MainDriftStatus { live_branch: None, has_remote, ahead: 0, behind: 0 });
    };
    if !has_remote {
        return Ok(MainDriftStatus { live_branch: Some(live), has_remote, ahead: 0, behind: 0 });
    }

    let branches = local_branch_names(&dir)?;
    if !branches.iter().any(|b| b == &live) {
        // Remote presumably has it, but nothing to diff it against locally.
        return Ok(MainDriftStatus { live_branch: Some(live), has_remote, ahead: 0, behind: 0 });
    }

    let cfg = auth.0.lock().unwrap().clone();
    let refspec = format!("+refs/heads/{live}:refs/remotes/origin/{live}");
    run_git_authed(&dir, &["fetch", "origin", &refspec], &cfg)?;

    let range = format!("{live}...origin/{live}");
    let counts = run_git(&dir, &["rev-list", "--left-right", "--count", &range])?;
    let mut parts = counts.split_whitespace();
    let ahead: u32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let behind: u32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    Ok(MainDriftStatus { live_branch: Some(live), has_remote, ahead, behind })
}

/// Empty string (not an error) means no remote is configured yet - a brand
/// new site directory that was never cloned from anywhere, which is a normal
/// state, not a failure.
#[tauri::command]
pub fn git_get_remote_url() -> Result<String, String> {
    ensure_site_repo()?;
    match run_git(&site_dir(), &["remote", "get-url", "origin"]) {
        Ok(url) => Ok(url.trim().to_string()),
        Err(_) => Ok(String::new()),
    }
}

#[tauri::command]
pub fn git_set_remote_url(url: String) -> Result<(), String> {
    ensure_site_repo()?;
    let dir = site_dir();
    let has_remote = !run_git(&dir, &["remote", "get-url", "origin"])
        .unwrap_or_default()
        .trim()
        .is_empty();
    if has_remote {
        run_git(&dir, &["remote", "set-url", "origin", &url])?;
    } else {
        run_git(&dir, &["remote", "add", "origin", &url])?;
    }
    Ok(())
}

#[tauri::command]
pub fn git_push(auth: State<GitAuthConfigState>) -> Result<String, String> {
    ensure_site_repo()?;
    let dir = site_dir();
    let branch = run_git(&dir, &["rev-parse", "--abbrev-ref", "HEAD"])?.trim().to_string();
    let cfg = auth.0.lock().unwrap().clone();
    run_git_authed(&dir, &["push", "-u", "origin", &branch], &cfg)
}

#[tauri::command]
pub fn git_pull(auth: State<GitAuthConfigState>) -> Result<String, String> {
    ensure_site_repo()?;
    let dir = site_dir();
    let branch = run_git(&dir, &["rev-parse", "--abbrev-ref", "HEAD"])?.trim().to_string();
    let cfg = auth.0.lock().unwrap().clone();
    run_git_authed(&dir, &["pull", "origin", &branch], &cfg)
}

/// Clones a GitHub repo to `destination` (an absolute path - the frontend
/// gets one from its own directory picker, same as "Change site...") - used
/// by the first-run "start fresh or clone a site" onboarding flow. Not
/// scoped to the CURRENTLY edited site at all (doesn't call ensure_site_repo
/// or use site_dir()) since the whole point is picking a NEW site directory
/// that doesn't exist as a git repo, or even as a directory, yet.
///
/// Runs with the OS temp directory as git's working directory, not ".": the
/// clone itself only cares about `destination` (an absolute path), so the
/// cwd is otherwise irrelevant - but a GUI-launched desktop app can't assume
/// anything about its own inherited working directory the way a
/// terminal-launched process can. Using "." here previously meant that on at
/// least one real install, where the app's own process cwd apparently
/// didn't exist, spawning git failed with ENOENT ("No such file or
/// directory (os error 2)") even though git itself was correctly installed
/// - indistinguishable, from that error alone, from git not being found on
/// PATH at all (see describe_git_spawn_error above).
#[tauri::command]
pub fn git_clone_repo(url: String, destination: String, auth: State<GitAuthConfigState>) -> Result<String, String> {
    let cfg = auth.0.lock().unwrap().clone();
    run_git_authed(&std::env::temp_dir(), &["clone", &url, &destination], &cfg)
}
