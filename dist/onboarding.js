// First-run onboarding: a brief welcome, then Settings (name + optional
// GitHub PAT/username), then a choice between the bundled sample site or
// cloning a real one from GitHub. Skippable at every step - this never
// blocks using the app, just nudges toward the setup that makes the rest of
// it (attribution, GitHub sync) actually useful from the start.

import { switchToSiteDir, wirePanelKeys, describeGitError, showError } from "./editor-core.js";

const { invoke } = window.__TAURI__.core;

const welcomePanel = document.getElementById("onboarding-welcome-panel");
const sitePanel = document.getElementById("onboarding-site-panel");
const siteStatus = document.getElementById("onboarding-site-status");
const cloneUrlInput = document.getElementById("onboarding-clone-url");
const cloneDestinationLabel = document.getElementById("onboarding-clone-destination");
const cloneSshHint = document.getElementById("onboarding-clone-ssh-hint");

// A pasted SSH-style link (git@github.com:... or ssh://...) works fine for
// someone who already has SSH set up (Sean, Dave) but is a dead end for
// anyone who doesn't - a failure there surfaces as raw SSH/git errors this
// app has no way to make friendly (see describeGitError). Flagged as soon
// as it's typed rather than only after a failed clone.
cloneUrlInput.addEventListener("input", () => {
  const url = cloneUrlInput.value.trim();
  const looksLikeSsh = /^git@/.test(url) || /^ssh:\/\//.test(url);
  cloneSshHint.style.display = looksLikeSsh ? "block" : "none";
  cloneSshHint.textContent = looksLikeSsh
    ? "This looks like an SSH link. If you're not sure what that means, use the HTTPS link instead (see above)."
    : "";
  updateCloneDestinationDisplay();
});

// The folder picker ("Choose a different location...") picks a PARENT
// folder to clone INTO, not the final destination itself - git clone
// creates a new subfolder named after the repo, and requires that subfolder
// not already exist (or be empty). Defaults to this platform's own
// Documents folder (set once the site panel opens, see openSiteStep) so a
// non-technical author isn't asked to navigate anywhere on first use.
let chosenParentDir = null;

// Mirrors git's own default clone-folder naming: the URL's last path
// segment, minus a trailing ".git" - works for both HTTPS and SSH-style
// URLs since both end in ".../repo-name(.git)".
function repoNameFromUrl(url) {
  const last = url.trim().replace(/\/+$/, "").split("/").pop() || "";
  return last.replace(/\.git$/i, "") || "site";
}

// chosenParentDir comes from this platform's own path separator (Rust's
// dirs::document_dir() / the native folder picker) - joining with whichever
// separator it's already using keeps the displayed path looking native
// instead of mixing "/" and "\".
function joinPath(parent, child) {
  const sep = parent.includes("\\") && !parent.includes("/") ? "\\" : "/";
  return parent.replace(/[\\/]+$/, "") + sep + child;
}

function updateCloneDestinationDisplay() {
  cloneDestinationLabel.textContent = chosenParentDir
    ? joinPath(chosenParentDir, repoNameFromUrl(cloneUrlInput.value))
    : "";
}

const finishOnboarding = async () => {
  sitePanel.style.display = "none";
  welcomePanel.style.display = "none";
  try {
    await invoke("mark_onboarding_complete");
  } catch (err) {
    console.error("couldn't record onboarding completion:", err);
  }
  // tour.js listens for this to auto-fire the feature tour right after
  // setup finishes, not instead of/during it - on a pre-existing install
  // (onboarding already complete, this never runs), it checks on its own.
  document.dispatchEvent(new Event("beedance:onboarding-complete"));
};

const openSiteStep = () => {
  welcomePanel.style.display = "none";
  siteStatus.textContent = "";
  cloneUrlInput.value = "";
  chosenParentDir = null;
  cloneDestinationLabel.textContent = "";
  sitePanel.style.display = "flex";
  invoke("default_clone_parent_dir").then((dir) => {
    if (!dir) return;
    chosenParentDir = dir;
    updateCloneDestinationDisplay();
  });
};

document.getElementById("onboarding-welcome-continue").addEventListener("click", () => {
  welcomePanel.style.display = "none";
  // Reuses the real Settings page (settings.js already owns its load/save
  // logic) instead of a separate onboarding-specific form - clicking its
  // own link fires the exact same wiring a real click would. "This
  // installation" (name, GitHub PAT - what onboarding actually cares
  // about) is the first, top-most zone on that page now, so there's
  // nothing left to switch to like the old tabbed dialog needed.
  document.getElementById("open-settings").click();
  // Settings is a persistent page now, not a modal with its own "close" -
  // move on to the next onboarding step once the user navigates away from
  // it to anywhere else, rather than waiting for an explicit close.
  const onPageChange = (e) => {
    if (e.detail.page === "settings") return;
    document.removeEventListener("beedance:page-changed", onPageChange);
    openSiteStep();
  };
  document.addEventListener("beedance:page-changed", onPageChange);
});

document.getElementById("onboarding-welcome-skip").addEventListener("click", finishOnboarding);
document.getElementById("onboarding-site-start-fresh").addEventListener("click", finishOnboarding);

document.getElementById("onboarding-clone-choose-folder").addEventListener("click", async () => {
  try {
    const folder = await window.__TAURI__.dialog.open({
      directory: true,
      multiple: false,
      defaultPath: chosenParentDir || undefined,
      title: "Choose where to create the new site folder",
    });
    if (!folder) return;
    chosenParentDir = folder;
    updateCloneDestinationDisplay();
  } catch (err) {
    showError(err);
  }
});

document.getElementById("onboarding-clone-confirm").addEventListener("click", async () => {
  const url = cloneUrlInput.value.trim();
  if (!url) {
    siteStatus.textContent = "Enter a repository URL first.";
    return;
  }
  if (!chosenParentDir) {
    siteStatus.textContent = "Choose a location first.";
    return;
  }
  const destination = joinPath(chosenParentDir, repoNameFromUrl(url));
  try {
    if (await invoke("path_exists", { path: destination })) {
      showError(`Something already exists at ${destination} - choose a different location, or rename/remove it first.`);
      return;
    }
  } catch (err) {
    showError(err);
    return;
  }
  siteStatus.textContent = "Cloning...";
  try {
    await invoke("git_clone_repo", { url, destination });
    await switchToSiteDir(destination);
    siteStatus.textContent = "Cloned.";
    await finishOnboarding();
  } catch (err) {
    siteStatus.textContent = "";
    showError(describeGitError(err));
  }
});

wirePanelKeys(welcomePanel, "onboarding-welcome-continue", "onboarding-welcome-skip");
wirePanelKeys(sitePanel, null, "onboarding-site-start-fresh");

invoke("has_completed_onboarding").then((done) => {
  if (!done) {
    welcomePanel.style.display = "flex";
  }
});
