Desktop app (Tauri) for editing a markdown-and-frontmatter, git-backed static
site, driving an existing static site generator (Zola, via a bundled sidecar)
instead of reimplementing a render pipeline. See `docs/theme-architecture.md`
for the theme-compatibility and cross-backend design thinking, and
`docs/user-guide.md` for the full day-to-day user guide once it's installed.

> **Alpha.** Actively developed, used for real by a small group, but still
> rough in places - expect bugs, missing polish, and things that change
> between versions. Feedback and bug reports are genuinely useful at this
> stage - open one at
> [this repo's Issues page](https://github.com/sean-abbott/beedance-ssg-editor/issues).

# Install

Download the latest release for your OS from
[this repo's Releases page](https://github.com/sean-abbott/beedance-ssg-editor/releases) -
no build tools or command line needed.

- **macOS**: download the `.dmg` (`aarch64` for Apple Silicon Macs, `x86_64`
  for Intel), open it, and drag the app into Applications.
- **Windows**: download and run the `-setup.exe` installer (`x64` for an Intel/AMD PC, `arm64`
  for an ARM-based one, e.g. a Copilot+ PC) - prefer this over the `.msi` also provided, since
  the security-warning bypass below isn't reliably available on the `.msi`.
- **Linux**: download the `.deb` or `.rpm`, whichever matches your
  distribution.

## About the security warning on first launch

The first time you open it, macOS or Windows will likely show a warning -
macOS says it's "from an unidentified developer" (or won't offer to open it
at all); Windows says "Windows protected your PC". Both mean the same thing:
this app isn't signed with a paid developer certificate. Which..I'm not going
to pay for a developer certificate.

- **Windows**: click "More info", then "Run anyway". If there's no "Run anyway" option (seen
  with the `.msi` installer specifically - its SmartScreen integration doesn't reliably offer
  the bypass the way the `.exe` does), either switch to the `-setup.exe` installer instead, or
  right-click the downloaded installer → Properties → check "Unblock" at the bottom → OK, then
  run it again.
- **macOS**: right-click (or Control-click) the app in Applications and
  choose "Open", then confirm "Open" in the dialog that appears - you only
  need to do this once. If right-clicking doesn't offer an "Open" option (or
  nothing happens), open System Settings → Privacy & Security, scroll to the
  Security section, and click "Open Anyway" next to the message about this
  app, then confirm in the dialog that follows. If that still doesn't work,
  the Terminal fallback is to clear the quarantine attribute Gatekeeper
  checks directly:
  ```
  xattr -cr /Applications/beedance-ssg-editor.app
  ```
  (adjust the path if you installed it somewhere else), then open the app
  normally.

# For users

If you're just going to be editing a site with this app (not working on the
app itself), this is the part that matters to you - skip down to "Dev Setup"
only if you're setting up a build environment.

You will need two accounts before you can use this well. Github and cloudflare.
Github hosts the content, cloudflare hosts the pictures.


**A GitHub account.** If you don't have one, it's free - sign up at
github.com. This app uses GitHub to sync your drafts and let other people
review them, and almost everyone editing a site will also need a personal
access token (basically a password made just for this one app) from their
GitHub account, pasted into this app's Settings page under "GitHub sync."
The Settings page itself tells you exactly what permissions to grant it when
you create one - just follow that.

**Image upload credentials**, but only if you'll be adding photos to pages.
Whoever administers the site you're editing hands these out - they're
generated from a small admin tool on their end, not something you sign up
for yourself. Paste what they give you into Settings, under "Image uploads -
your credentials." If you're not uploading images, ignore this entirely.

One more thing to check: Settings → "This site" → "Image uploads (Cloudflare
R2 bucket)" - the bucket name and public URL the site uploads images to.
Whoever set this site up should have already committed that into the site's
own repo, so cloning it pulls those fields in pre-filled. If they're blank
when you get there, ask whoever administers the site for the bucket name
and public URL and paste those in too - a one-time thing, not per-person
like the credentials above.

Everything else in Settings (your display name, image size presets) is
optional polish - you don't need to touch it to get going.

# Dev Setup

```
just dev
```

Fetches the pinned Zola sidecar binary for your OS/architecture automatically
on first run (and on any later version bump) - macOS (Intel or Apple
Silicon), Linux (x86_64 or aarch64), and Windows under a bash environment
(Git Bash/MSYS/WSL) are all auto-detected.

Needs the Tauri CLI (`cargo install tauri-cli --locked`) and, per platform:

- **Linux**: `libwebkit2gtk-4.1-dev`, `build-essential`, `libssl-dev`,
  `libayatana-appindicator3-dev`, `librsvg2-dev`
- **macOS**: Xcode Command Line Tools (`xcode-select --install`)
- **Windows**: Microsoft C++ Build Tools ("Desktop development with C++"),
  WebView2 (bundled since Windows 10 v1803+), and the MSVC Rust toolchain as
  default host triple

By default this edits the bundled `sample-site/` (a minimal Zola site, useful
for trying things out). To work on a real site instead:

```
just set-site /path/to/your/site
```

Writes a `site_dir` pointer file to this platform's standard config directory
(e.g. `~/.config/beedance-ssg-editor/` on Linux, `~/Library/Application
Support/beedance-ssg-editor/` on macOS), which the app reads on every launch
(a `BEEDANCE_SITE_DIR` env var overrides this if set). The same directory can
also be switched from inside the app via the "Change site…" button. Remove
that file to fall back to `sample-site/` again.

# Site config vs. personal config

Settings live in one of two places, and the app's own Settings page is split
into matching sections (see `docs/user-guide.md` for the full reference):

- **Site config** (`<site>/.beedance/`) - committed to the site's own repo,
  shared by everyone who edits it: image size presets, the R2 bucket/public
  URL a site uploads shared images to, and whether this site is flagged as
  having more than one editor (gates the direct-push-to-live-branch
  warning). Nothing here is ever secret - it has to be safe to assume that
  repo is public, whether or not it actually is.
- **Personal config** (this platform's standard config directory, same one
  `site_dir` lives in, above) - per-installation, never committed: your
  display name, the feature-tour toggle, the network-serve/phone-preview
  toggles, your own R2 credentials (including the account ID, which grants
  no access by itself but still isn't something to commit), and your own
  GitHub personal access token for syncing the site (a fine-grained token,
  scoped to just that one repository, with Contents and Pull requests
  read/write - each collaborator creates their own via GitHub's own token
  settings UI, since unlike R2 credentials one person can't mint a GitHub
  token for someone else). Setting up real branch protection (see "What's
  actually built") additionally needs Administration access on that token.

# What's actually built

See `docs/user-guide.md` for the full walkthrough; this is the short version.

- **Content editing.** Tabbed multi-file editing (each tab has its own
  buffer, dirty indicator, and independent ~1.2s debounced autosave),
  external-edit detection per tab, a frontmatter block shown de-emphasized
  and read-only above the body (known fields like title/date/tags/authors
  laid out plainly, a raw-edit toggle for anything else), a formatting
  toolbar, image insertion, and an internal-link picker that searches the
  site's own pages by title or path instead of requiring a hand-typed path.
  Template (Tera/HTML), CSS, and JS files are deliberately out of scope -
  this app edits content only; use a regular code editor for those.
- **Live preview**, in a separate window (not embedded), with a Back/
  Forward/Reload browser-style toolbar and a phone-size toggle that persists
  as a standing preference. Backed by the SSG's own dev server (`zola
  serve`), so hot-reload comes from the SSG itself, not anything this app
  does.
- **Drafts, review, and publish.** A draft is a real git branch under the
  hood, but nothing about using one requires knowing git: start a draft,
  checkpoint (commit) your changes with a description, send them to GitHub,
  and open a pull request - all from the Drafts page. Review someone else's
  draft read-only with inline feedback and an approve action; publish your
  own draft (author-only, server-enforced) with one click once it's ready.
  A persistent header indicator always shows which draft you're on, or
  "Live (main)" when you're editing the live site directly.
- **Multi-editor safety**: an optional per-site setting (auto-detected once
  more than one author has saved a page, or set manually) that warns before
  checkpointing or sending changes directly to the live branch, plus a
  one-click way to set up real GitHub branch protection requiring review
  before anything reaches the live site - the only protection that can't be
  bypassed by a direct git push outside the app entirely.
- **A first-use guided tour** covering the sidebar, Preview, and the draft
  indicator, re-triggerable anytime, with a Settings toggle to suppress the
  automatic first-launch popup.
- **Git integration**: the site directory is its own repo (auto-`git init`
  if it doesn't have one yet), separate from this app's own repo. `git
  status`/commit/push/pull all operate against the site, not this app.
- **Theme vendoring** (`just add-theme`) and **configurable site directory**
  (`just set-site`) - see below and the Setup section.

# Vendoring a theme

```
just add-theme <name> <git-url>
```

Copies a Zola theme (e.g. `just add-theme abridge https://github.com/jieiku/abridge`)
into `<site>/themes/<name>` - a plain copy, not a git submodule. Set
`theme = "<name>"` in the site's `config.toml` to activate it, and remove any
site-level `templates/` files with the same name as ones the theme provides,
or they'll shadow the theme's own. Customizing the vendored theme's own
templates/CSS/JS afterward needs a regular code editor - this app only edits
content, not template files (see "What's actually built" above).

## Making a theme read the Menu page's data

The Menu page in the app edits `[[extra.menu]]` array-of-tables entries in
`config.toml` - this is this app's own convention, not a Zola or theme
standard, so a theme has to actually be written (or adjusted) to loop over
`config.extra.menu` for anything edited there to show up in the site's nav at
all. Each entry has:

- `name` - the link's visible label.
- `url` - either an absolute `http(s)://` address, or a Zola content-relative
  reference like `@/about/_index.md` (resolve it with Zola's own `get_url()`,
  not as a literal string - that's what makes it survive the site's
  `base_url`/permalink settings changing later).
- `parent` (optional) - present only on an entry nested under a top-level
  one; its value is that top-level entry's own `name`. Absent entirely on a
  top-level entry. One level of nesting only.

A top-level-only theme just needs a loop that skips any entry with a
`parent`:

```jinja2
<ul>
  {%- for item in config.extra.menu %}{% if not item.parent %}
  {%- if item.url is matching(pat="^http[s]?://") %}{% set href = item.url %}{% else %}{% set href = get_url(path=item.url) %}{% endif %}
  <li><a href="{{ href }}">{{ item.name }}</a></li>
  {%- endif %}{% endfor %}
</ul>
```

To also render nested entries as a dropdown/submenu under their parent, add
an inner loop that matches each top-level entry's own `name` against other
entries' `parent`:

```jinja2
<ul>
  {%- for item in config.extra.menu %}{% if not item.parent %}
  {%- if item.url is matching(pat="^http[s]?://") %}{% set href = item.url %}{% else %}{% set href = get_url(path=item.url) %}{% endif %}
  <li><a href="{{ href }}">{{ item.name }}</a><ul class="submenu">
    {%- for kid in config.extra.menu %}{% if kid.parent and kid.parent == item.name -%}
    {%- if kid.url is matching(pat="^http[s]?://") %}{% set khref = kid.url %}{% else %}{% set khref = get_url(path=kid.url) %}{% endif -%}
    <li><a href="{{ khref }}">{{ kid.name }}</a></li>
    {%- endif %}{% endfor -%}
  </ul></li>
  {%- endif %}{% endfor %}
</ul>
```

Pair that with CSS that hides `.submenu` by default and shows it on hover/
focus of its parent `<li>` (and keeps it always visible, non-absolutely
positioned, under a narrow/mobile layout, since hover doesn't exist on
touch). A theme that doesn't do any of this still works - nested entries
just won't render at all, since they're never reached by a loop that only
checks `not item.parent` - rather than appearing flattened into the
top-level nav or erroring.

# Build

```
just build
```

# Admin tooling: beedance-cli

A separate binary (`cli/`, its own Cargo workspace member - no GTK/webkit
dependency, meant for an admin's terminal, not for every non-technical user
to install) for issuing scoped per-person storage credentials, so a
committee member never has to touch a hosting provider's own dashboard:

```
cargo run -p beedance-cli -- config set-admin-token   # your own top-level Cloudflare API token, once
cargo run -p beedance-cli -- create-user-key           # issues one scoped R2 credential to hand off
```

Only knows how to talk to Cloudflare R2 today - see `src-tauri/src/zola.rs`
for the same "one real implementation, named boundary, no speculative
plugin system" reasoning applied to storage providers instead of SSGs.
