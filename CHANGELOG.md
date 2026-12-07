# Changelog

## 0.6.0 - 2026-12-06

### Added

- Keyboard shortcuts in the Editor for Bold (Ctrl/Cmd+B), Italic (Ctrl/Cmd+I),
  Link (Ctrl/Cmd+K), Heading/Subheading (Ctrl/Cmd+Alt+2/3), and Quote
  (Ctrl/Cmd+Shift+.) - each toolbar button's hover tooltip now shows its
  shortcut too. Inline code and the two list buttons intentionally have no
  shortcut - no clear standard convention for those across other editors.

## 0.5.2 - 2026-12-06

### Fixed

- A page or section created via the Menu page's "Add link..." (New
  page.../New section...) never showed up on the Pages page afterward -
  that creation path had no way to tell Pages its cached list was stale.
  Pages now reloads its list every time you navigate to it, the same way
  Drafts and Settings already do, rather than only on the very first visit
  each session.

## 0.5.1 - 2026-12-06

### Fixed

- The Editor's Insert dropdown (Image, Image from a web link, Date/time,
  Tags) is now 4 plain top-level toolbar buttons instead of hidden behind
  a menu - there was room for them already.
- Adding a tag to a post: arrow-down-then-Enter to pick a suggested tag
  (from every tag already used anywhere on the site) now actually works -
  the native browser autocomplete this used before doesn't reliably
  support keyboard selection, and isn't something JS can detect or fix at
  all, since a native dropdown's own highlighted option isn't exposed to
  script. Replaced with the same searchable dropdown the Open-file box and
  Menu page's page picker already use.

## 0.5.0 - 2026-12-03

### Added

- Menu page: a link can be nested under a top-level one (its "Parent"
  dropdown), one level deep - for a theme whose template renders it as a
  dropdown/submenu. Renaming a top-level entry updates its children's
  parent automatically; removing one that has children asks whether to
  remove them too or keep them, promoted back to top-level. See the
  README's "Making a theme read the Menu page's data" for what a theme's
  own template needs to do with this.

## 0.4.3 - 2026-11-28

### Fixed

- 0.4.2's `\\?\C:\...` fix only stopped a NEW site switch from writing that Windows path form -
  an install that had already switched sites once before updating kept the bad value forever,
  since nothing re-read-and-cleaned what was already stored in the site pointer file or the
  known-sites list. Every single git operation runs measurably slower against a `\\?\`-prefixed
  working directory, not just the switch itself - this is likely why "every operation on Windows
  is slow" was reported, not only the site picker. Both are now cleaned up automatically on
  read, with no need to re-pick the site to fix it.

## 0.4.2 - 2026-11-28

### Fixed

- Switching sites on Windows (via the sidebar's site selector) could hang - `std::fs::canonicalize`
  always returns Windows' extended-length-path form (`\\?\C:\...`), which then got written into
  the site pointer file and handed to every `git.exe` call as its working directory; many Windows
  git builds don't handle that prefix cleanly. Switched to the `dunce` crate, which gives the same
  canonical path without that prefix for the overwhelming majority of real paths. Found on a real
  Windows install, not reproduced locally - worth re-confirming on a real Windows machine.
- A site with no commits yet could get permanently stuck with no HEAD at all ("fatal: ambiguous
  argument 'HEAD'" on every git operation) if its one-time bootstrap commit failed the first time
  - likely on a fresh machine with no git `user.name`/`user.email` configured anywhere, which a
  fresh Windows git install doesn't prompt for. That bootstrap commit, and every real checkpoint
  from now on, use an explicit identity instead of relying on the machine's own global git config -
  checkpointing no longer depends on git being pre-configured at all.

## 0.4.1 - 2026-11-28

### Added

- Windows ARM64 (`.msi`) installer, built on GitHub's native `windows-11-arm` runner. Zola has
  no native Windows ARM64 build, so this ships the x86_64 Zola binary, which runs under
  Windows 11's built-in x64 emulation.
- "Revert to Live (main)..." as a top-level Editor toolbar button - a real `git reset
  --hard` to whatever branch is live, discarding every change on the current branch
  (uncommitted or already checkpointed). The direct fix for accidentally editing straight
  on main and wanting to back out cleanly - confirmed before running, since it can't be
  undone.
- "Discard all..." on the Drafts page's Review Changes card - discards every uncommitted
  change on the current branch at once, but keeps whatever's already been checkpointed
  (unlike "Revert to Live", which also throws away local commits). The per-file "Discard
  changes to this file" trash icon is still there for just one file.
- Drafts page now shows branches that exist on GitHub but not yet on this computer (a plain
  clone already downloads this information, it just was never surfaced) with a "Check out"
  action per branch.

### Fixed

- The GitHub personal access token and R2 upload credentials in Settings are now per-site,
  not a single value shared across every site the switcher knows about - each is normally
  scoped to one specific repo/bucket, so a single global slot stopped making sense once
  managing more than one site became a real, supported thing. Existing single-site installs
  migrate automatically; nothing to re-enter.
- Switching sites from the sidebar's site selector while Settings, Drafts, Pages, Media,
  Tags, or Menu happened to already be the open page left all of them showing the PREVIOUS
  site's data (git remote/token, branches, pages, media, tags, menu) until you navigated
  away and back - none of them were listening for a site switch, only for navigating to
  that page in the first place. Worse than cosmetic for Settings specifically: saving while
  it showed stale data could persist the wrong site's token or URL.

## 0.4.0 - 2026-11-28

### Added

- Real site switcher: "Change site..." in the sidebar is now a dropdown listing every
  site this app has ever pointed at, with "Pick an existing folder..." and "Clone from
  GitHub..." to add another - both available any time, not just during first-run
  onboarding. A folder picked from outside `~/Documents/beedance-sites` (the new default
  location for anything this app creates) is moved there automatically. Each entry has a
  "remove" button that only drops it from this list - never touches anything on disk.

### Fixed

- The sidebar's site name could overflow its column and visually overlap the toolbar
  (and bury the "Open file" search box underneath it) once real site paths got longer
  than the bundled sample site's short one.

## 0.3.2 - 2026-11-28

### Fixed

- "Start with the sample site" resolved straight to the bundled resource copy, which a
  packaged install often can't write into (a `.deb` installs its resources under a
  root-owned system path) - any save or git operation against it would fail with a
  permissions error. The sample site is now copied into a writable per-installation
  location the first time it's needed, instead of being used in place.

### Changed

- `release.yml` now refuses to rebuild a version that's already a published (non-draft)
  GitHub release, instead of silently overwriting its assets with no version-number signal
  anything changed - bump the version instead, or override deliberately via a manual
  `workflow_dispatch` run.

## 0.3.1 - 2026-11-28

### Fixed

- Cloning a site during onboarding could fail with a raw "No such file or directory (os
  error 2)" even on a machine with git installed - the clone command ran with the app's own
  (unpredictable, GUI-launched) working directory instead of a guaranteed-to-exist one. A
  genuine "git isn't installed" case now shows a real message with a clickable download link
  instead of the raw OS error.
- The clone destination picker now picks a parent folder (defaulting to this platform's
  Documents folder) and creates the actual site folder from the repository's name, instead
  of cloning directly into whatever folder was picked - matches git's own clone behavior,
  and avoids failing outright on an already-non-empty folder.
- "Start with the sample site" could hit the same "git isn't installed" error on any real
  packaged install (not just during onboarding): the bundled sample site was resolved from a
  path baked in at compile time on whichever machine built the release, which never exists
  on an end user's computer. The sample site is now bundled as a real app resource and
  resolved at runtime instead.
- Any git operation run against a site folder that doesn't actually exist on this computer
  (e.g. a `site_dir` pointer copied over from a different machine, naming a path that was
  never real here) now says so directly, instead of surfacing the same misleading "git isn't
  installed" error.

### Changed

- Linux `.deb`/`.rpm` packages now declare `git` as a hard dependency, so installing the
  package guarantees it's present.
- README: added a "For users" section covering just the accounts/settings a non-technical
  editor needs (GitHub account + token, image-upload credentials), separate from the
  developer-facing build instructions.

## 0.3.0 - 2026-10-05

### Added

- Drafts pane: a dedicated sidebar destination for switching between local drafts, with a
  persistent header indicator showing which one you're on (or "Live (main)" when you're not).
- Full review workflow: open a pull request from a draft, review someone else's draft
  read-only with inline feedback comments, approve it, and publish (merge) your own back to
  the live site - all without leaving the app or touching git directly.
- Reviews page, separate from Drafts, for reviewing someone else's work; a Reviews-specific
  banner shows if the draft you're reviewing gets published while you're still looking at it.
- Feedback: leave and read comments on a draft directly in the app, backed by GitHub PR
  comments.
- Publish to live site: merge your own draft's pull request with one click - author-only,
  enforced by the GitHub API itself, not just hidden in the UI; falls back to "Open on
  GitHub" for anything more complicated than a clean merge.
- Detects a draft that was already published (merged) outside the app and offers to clean up
  the stale local branch; also supports deleting a draft you've simply abandoned.
- Frontmatter box: a page's title/date/tags/authors/template/etc. show de-emphasized and
  read-only above the body text instead of mixed into one editable block. A "manually edit"
  toggle still lets you touch the raw block directly, and any field the app doesn't have a
  dedicated label for still lists (never hidden) below a divider.
- First-use guided tour, highlighting the sidebar, Start preview, the header's draft
  indicator, and Settings - re-triggerable anytime from the compass button in the header,
  with a Settings toggle to turn off the automatic first-launch popup.
- Internal link autocomplete: the Link toolbar button can search this site's own pages by
  title or path and insert a correct link, instead of requiring a hand-typed path; clicking
  Link while already inside an existing link now re-opens it for editing instead of
  inserting a duplicate next to it.
- Multi-editor safety: an optional per-site setting (auto-detected once more than one author
  has ever saved a page, or set manually) warns before checkpointing or sending changes
  directly to the live branch, with a real choice (start a draft instead, or proceed
  anyway) rather than just blocking you. A one-click option sets up real GitHub branch
  protection (or links to GitHub's own settings to do it by hand) requiring a pull request
  before anything reaches the live site.
- GitHub personal access token validation in Settings - checks the token is actually valid
  and has the permissions this app needs, rather than finding out the hard way later.
- Phone-preview size is now a standing preference that persists across restarts and applies
  whether or not a preview window happens to be open, instead of only working while one
  already was.
- A real app icon (a bumblebee + flight trail, CC0-licensed art), replacing the placeholder.

### Changed

- In-app template (Tera/HTML) editing removed - this app is content-only now. Template,
  CSS, and JS changes belong in a dedicated code editor; the file picker and Open-file
  search only ever show content files.
- "Commit" renamed to "checkpoint" throughout the user-facing text, to avoid git jargon.
- The live branch is labeled "Live (main)" everywhere it used to just show the raw branch
  name; editing it directly with unsaved changes (not a draft) gets its own warning-colored
  indicator instead of looking identical to a clean live site.
- The header's draft indicator is a real dropdown (Review & checkpoint, Publish, Go to
  Drafts) on every page except the Editor, which already has its own banner for those same
  actions.

### Fixed

- The preview window navigates directly to the site instead of using an embedded iframe -
  fixes back/forward/reload, which never reliably worked under the old design.
- Autosaving a brand-new post, before it has any frontmatter stamped yet, no longer moves
  the cursor elsewhere in the document mid-typing.
- Discarding an uncommitted change to a file now properly reverts it on disk and no longer
  leaves branch-switching blocked afterward.
- Reviewing someone else's draft no longer lets your own pull requests show up as
  reviewable.
- Switching branches (or discarding a file) no longer triggers a false "changed on disk
  externally" notification for a file that was only changed by that same action.
- The Pages list's tag "+N" overflow count now always matches what's actually hidden,
  instead of occasionally being off by a couple.

## 0.2.0 - 2026-09-27

### Changed

- Major visual redesign: left-sidebar layout (site switcher; Editor/Pages/Media/Tags/Settings
  nav) replaces the old header-plus-toolbar-row stack. New typography/spacing/shadow/color
  design tokens, an inline SVG icon set, and dropdown "app menus" (File/Insert/branch) in
  place of a flat row of buttons.
- Tags, Pages, Media, and Settings are now full pages reached from the sidebar, not modals.
  The site navigation editor moved from its own "Site menu..." modal into a section of the
  Pages page.
- Settings splits into "This installation" (personal, local-only) and "This site" (shared,
  committed) sections, visually set apart.
- Start/Stop preview, Phone preview, and Preview log moved into a persistent header so
  they're available from every page, not just the Editor.
- "Review a PR..." renamed to "Review someone's draft...", "Preview Server Log" renamed to
  "Preview log" - avoids introducing PR/git jargon for non-technical users.
- Settings has a working Blue/Bee theme switcher; Bee stays visually distinct (yellow/black/
  green) regardless of the OS's light/dark setting.

### Added

- Media library: real thumbnails, a per-image "..." menu (Rename, Edit alt text, Move between
  Local and R2), bulk "select all unused" plus a review-and-delete checklist, and detection +
  one-click (or bulk) localization of image references still pointing at an external host.
- Pages page: a browsable, filterable list of every page/post (by kind, title, and tag), with
  a tag-count click-through from the Tags page and a "used on N pages" click-through from the
  Media page, each landing here pre-filtered.
- Tags page: a persistent "Required" badge that hard-blocks rename/delete for any tag
  referenced by name in a template, and a search filter.
- Escape cancels an in-progress tag rename.

### Fixed

- Dropdown and kebab menus no longer get invisibly clipped inside a rounded, overflow:hidden
  container (e.g. Media's per-card menu) - they position against the viewport instead of the
  nearest positioned ancestor.
- Disabled buttons and inputs are visibly greyed out app-wide, instead of looking identical
  to enabled ones.
- The Media library now scans all of `static/`, not just `static/images/`, so images stored
  elsewhere under `static/` actually show up.

## 0.1.0

- Initial release.
