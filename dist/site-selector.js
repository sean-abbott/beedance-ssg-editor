// The sidebar's site switcher (the "Change site..." dropdown, now a real
// switcher): lists every site this app has ever pointed at (site.rs's
// known-sites list, kept in sync by set_site_dir itself), plus "Pick an
// existing folder..." and "Clone from GitHub..." to add another. Separate
// from onboarding.js - this is the SAME underlying actions (switch, clone),
// reachable any time after onboarding too, not just on first run.

import {
  switchToSiteDir,
  showError,
  describeGitError,
  currentSiteDir,
  repoNameFromUrl,
  joinPath,
  wirePanelKeys,
} from "./editor-core.js";
import { makeIcon } from "./icons.js";

const { invoke } = window.__TAURI__.core;

const siteSelectorList = document.getElementById("site-selector-list");
const siteSelectorTrigger = document.querySelector("#change-site > button");

const renderSiteSelectorList = async () => {
  let sites;
  try {
    sites = await invoke("list_known_sites");
  } catch {
    return;
  }
  siteSelectorList.innerHTML = "";
  for (const site of sites) {
    const row = document.createElement("div");
    row.className = "site-selector-row";

    const switchButton = document.createElement("button");
    switchButton.type = "button";
    switchButton.textContent = site.label;
    switchButton.title = site.path;
    if (site.path === currentSiteDir) switchButton.classList.add("site-selector-current");
    switchButton.addEventListener("click", async () => {
      try {
        await switchToSiteDir(site.path);
      } catch (err) {
        showError(err);
      }
    });

    const removeButton = document.createElement("button");
    removeButton.type = "button";
    removeButton.className = "secondary btn-icon";
    removeButton.title = "Remove from this list - doesn't delete anything on disk";
    removeButton.appendChild(makeIcon("trash"));
    removeButton.addEventListener("click", async () => {
      try {
        await invoke("remove_known_site", { path: site.path });
        renderSiteSelectorList();
      } catch (err) {
        showError(err);
      }
    });

    row.appendChild(switchButton);
    row.appendChild(removeButton);
    siteSelectorList.appendChild(row);
  }
};

siteSelectorTrigger.addEventListener("click", renderSiteSelectorList);
document.addEventListener("beedance:site-changed", renderSiteSelectorList);
renderSiteSelectorList();

document.getElementById("site-selector-pick-folder").addEventListener("click", async () => {
  try {
    const folder = await window.__TAURI__.dialog.open({
      directory: true,
      multiple: false,
      title: "Choose site directory",
      defaultPath: currentSiteDir,
    });
    if (!folder) return;
    // Consolidates a folder picked from anywhere on disk into
    // default_sites_root() (moving it there if it isn't already inside it)
    // before switching - see adopt_external_site_dir's own doc comment.
    const adopted = await invoke("adopt_external_site_dir", { path: folder });
    await switchToSiteDir(adopted);
  } catch (err) {
    showError(err);
  }
});

// --- "Clone from GitHub..." panel - same destination logic as
// onboarding.js's clone card (shared via editor-core.js's repoNameFromUrl/
// joinPath), just reachable any time, not only during first-run setup. ---

const clonePanel = document.getElementById("clone-site-panel");
const cloneUrlInput = document.getElementById("clone-site-url");
const cloneSshHint = document.getElementById("clone-site-ssh-hint");
const cloneDestinationLabel = document.getElementById("clone-site-destination");
const cloneStatus = document.getElementById("clone-site-status");
let cloneParentDir = null;

function updateCloneDestinationDisplay() {
  cloneDestinationLabel.textContent = cloneParentDir ? joinPath(cloneParentDir, repoNameFromUrl(cloneUrlInput.value)) : "";
}

cloneUrlInput.addEventListener("input", () => {
  const url = cloneUrlInput.value.trim();
  const looksLikeSsh = /^git@/.test(url) || /^ssh:\/\//.test(url);
  cloneSshHint.style.display = looksLikeSsh ? "block" : "none";
  cloneSshHint.textContent = looksLikeSsh
    ? "This looks like an SSH link. If you're not sure what that means, use the HTTPS link instead (see above)."
    : "";
  updateCloneDestinationDisplay();
});

document.getElementById("site-selector-clone").addEventListener("click", async () => {
  cloneUrlInput.value = "";
  cloneStatus.textContent = "";
  cloneSshHint.style.display = "none";
  cloneParentDir = null;
  cloneDestinationLabel.textContent = "";
  clonePanel.style.display = "flex";
  try {
    const dir = await invoke("default_clone_parent_dir");
    if (dir) {
      cloneParentDir = dir;
      updateCloneDestinationDisplay();
    }
  } catch {
    // Leave blank - "Choose a different location..." below still works.
  }
});

document.getElementById("clone-site-cancel").addEventListener("click", () => {
  clonePanel.style.display = "none";
});

document.getElementById("clone-site-choose-folder").addEventListener("click", async () => {
  try {
    const folder = await window.__TAURI__.dialog.open({
      directory: true,
      multiple: false,
      defaultPath: cloneParentDir || undefined,
      title: "Choose where to create the new site folder",
    });
    if (!folder) return;
    cloneParentDir = folder;
    updateCloneDestinationDisplay();
  } catch (err) {
    showError(err);
  }
});

document.getElementById("clone-site-confirm").addEventListener("click", async () => {
  const url = cloneUrlInput.value.trim();
  if (!url) {
    cloneStatus.textContent = "Enter a repository URL first.";
    return;
  }
  if (!cloneParentDir) {
    cloneStatus.textContent = "Choose a location first.";
    return;
  }
  const destination = joinPath(cloneParentDir, repoNameFromUrl(url));
  try {
    if (await invoke("path_exists", { path: destination })) {
      showError(`Something already exists at ${destination} - choose a different location, or rename/remove it first.`);
      return;
    }
  } catch (err) {
    showError(err);
    return;
  }
  cloneStatus.textContent = "Cloning...";
  try {
    await invoke("git_clone_repo", { url, destination });
    await switchToSiteDir(destination);
    clonePanel.style.display = "none";
  } catch (err) {
    cloneStatus.textContent = "";
    showError(describeGitError(err));
  }
});

wirePanelKeys(clonePanel, "clone-site-confirm", "clone-site-cancel");
