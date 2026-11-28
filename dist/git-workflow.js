// Local drafts (branch switching/creation), Review Changes (diff + commit +
// push/pull), and reviewing someone else's open pull request read-only -
// the git-facing UI built for pws-y8t, kept together since they share the
// review-mode state and the "flush the active tab, then do a git operation,
// then reload" pattern. Deliberately no merge/conflict-resolution UI
// anywhere here - Sean's call, for the foreseeable future a real divergence
// is handled by someone who knows git well enough to do it directly.

import {
  editorEl,
  fileSelect,
  activeTab,
  closeAllTabsQuietly,
  cancelTabAutosave,
  openTab,
  reloadTabFromDisk,
  refreshFileList,
  askConfirm,
  nowForZola,
  currentAuthorName,
  currentGithubUsername,
  banner,
  bannerMessage,
  reviewModeActive,
  setReviewModeActive,
  describeGitError,
  formatUncheckpointedFilesMessage,
  showError,
  wirePanelKeys,
  activeTabFullContent,
} from "./editor-core.js";
import { makeIcon } from "./icons.js";
import { showAppMainPage } from "./menus.js";

const { invoke } = window.__TAURI__.core;

const localDraftsList = document.getElementById("local-drafts-list");
const remoteBranchesSection = document.getElementById("remote-branches-section");
const remoteBranchesList = document.getElementById("remote-branches-list");
const localDraftsDriftStatus = document.getElementById("local-drafts-drift-status");
const localDraftsNewName = document.getElementById("local-drafts-new-name");
const localDraftsStatus = document.getElementById("local-drafts-status");

const draftFeedbackList = document.getElementById("draft-feedback-list");
const draftFeedbackStatus = document.getElementById("draft-feedback-status");
const draftPublishStatus = document.getElementById("draft-publish-status");

// pws-662d.7 - the Editor page's own escalated "you're on a draft" banner,
// with the same Feedback/Review & checkpoint/Publish actions as the Drafts
// page, reachable without navigating away mid-edit.
const editorDraftBanner = document.getElementById("editor-draft-banner");
const editorDraftBannerName = document.getElementById("editor-draft-banner-name");
const editorFeedbackCountLabel = document.getElementById("editor-feedback-count-label");
const editorBannerStatus = document.getElementById("editor-draft-banner-status");

const editorFeedbackModal = document.getElementById("editor-feedback-modal");
const editorFeedbackModalTitle = document.getElementById("editor-feedback-modal-title");
const editorFeedbackList = document.getElementById("editor-feedback-list");
const editorFeedbackStatus = document.getElementById("editor-feedback-status");

const editorReviewModal = document.getElementById("editor-review-modal");
const editorReviewModalTitle = document.getElementById("editor-review-modal-title");
const editorReviewModalSlot = document.getElementById("editor-review-modal-slot");
// Reparented in and back out again (same elements, same listeners) rather
// than a second copy of the Review-changes card's markup/logic - see the
// editor-review-open/-close handlers below.
const reviewChangesBody = document.getElementById("review-changes-body");
const reviewChangesBodyHome = reviewChangesBody.parentElement;

// Same {author, file, body} shape, same component, in two places: the
// Drafts page's "Feedback on this draft" card (pws-662d.4 - the author's
// own view) and the Reviews page's "Feedback so far" list (pws-662d.8 - a
// reviewer's view of what's already been said, same underlying PR while
// actively reviewing it, since entering review mode checks out that PR's
// own branch). One render function, two call sites, rather than a second
// near-identical copy.
const renderFeedbackItems = (containerEl, comments) => {
  containerEl.innerHTML = "";
  if (comments.length === 0) {
    const empty = document.createElement("div");
    empty.style.cssText = "font-size: 12px; color: var(--muted);";
    empty.textContent = "No feedback yet.";
    containerEl.appendChild(empty);
    return;
  }
  for (const comment of comments) {
    const item = document.createElement("div");
    item.className = "feedback-item";
    const meta = document.createElement("div");
    meta.className = "feedback-item-meta";
    const icon = makeIcon("pull-request");
    icon.style.width = "13px";
    icon.style.height = "13px";
    meta.appendChild(icon);
    const metaText = document.createElement("span");
    metaText.textContent = comment.file ? `${comment.author}, on ${comment.file}` : comment.author;
    meta.appendChild(metaText);
    item.appendChild(meta);
    const body = document.createElement("div");
    body.className = "feedback-item-body";
    body.textContent = comment.body;
    item.appendChild(body);
    containerEl.appendChild(item);
  }
};

const refreshDraftFeedback = async () => {
  draftFeedbackStatus.textContent = "";
  try {
    const comments = await invoke("github_list_feedback_for_current_draft");
    renderFeedbackItems(draftFeedbackList, comments);
    // Same data backs the Editor banner's "Feedback (N)" count - updated
    // here rather than a separate fetch, since this already runs on every
    // trigger that could change it (switching/creating a draft, exiting
    // review, etc.) via this function's own existing call sites.
    editorFeedbackCountLabel.textContent = comments.length > 0 ? `Feedback (${comments.length})` : "Feedback";
  } catch (err) {
    // A brand new site with no remote configured yet is a normal, common
    // state here, not a failure worth an error popup over - quiet inline
    // text instead, same tone as the card's own "no feedback yet" case.
    draftFeedbackList.innerHTML = "";
    draftFeedbackStatus.textContent = String(err);
    editorFeedbackCountLabel.textContent = "Feedback";
  }
};

// Opens the SAME feedback data in a modal from the Editor page's banner -
// re-fetched fresh rather than trusting the banner badge's last count,
// which could be stale by the time this is clicked.
document.getElementById("editor-feedback-open").addEventListener("click", async () => {
  editorFeedbackModalTitle.textContent = `Feedback — ${editorDraftBannerName.textContent}`;
  editorFeedbackStatus.textContent = "";
  editorFeedbackModal.style.display = "flex";
  try {
    renderFeedbackItems(editorFeedbackList, await invoke("github_list_feedback_for_current_draft"));
  } catch (err) {
    editorFeedbackList.innerHTML = "";
    editorFeedbackStatus.textContent = String(err);
  }
});

document.getElementById("editor-feedback-close").addEventListener("click", () => {
  editorFeedbackModal.style.display = "none";
});

// Reparents review-changes-body (the Drafts page's actual list/diff/commit
// elements) into the modal and back - one implementation of Review changes,
// shown inline there and as a modal here, never two divergent copies.
document.getElementById("editor-review-open").addEventListener("click", async () => {
  editorReviewModalTitle.textContent = `Review changes — ${editorDraftBannerName.textContent}`;
  editorReviewModalSlot.appendChild(reviewChangesBody);
  editorReviewModal.style.display = "flex";
  await refreshReviewChanges().catch((err) => showError(err));
});

document.getElementById("editor-review-close").addEventListener("click", () => {
  reviewChangesBodyHome.appendChild(reviewChangesBody);
  editorReviewModal.style.display = "none";
});

wirePanelKeys(editorFeedbackModal, null, "editor-feedback-close");
wirePanelKeys(editorReviewModal, "review-changes-commit", "editor-review-close");

// Nothing re-fetches this card on its own while you're already sitting on
// an open Drafts page - the existing triggers (page-changed, switching/
// creating a draft, an external branch change) all require actually
// leaving and coming back, or something else happening first. Sean posted
// a comment on GitHub directly and it didn't appear until exactly that -
// same manual escape hatch the Reviews page's PR list already has.
document.getElementById("draft-feedback-refresh").addEventListener("click", refreshDraftFeedback);

// The persistent header pill (every page, not just Editor/Drafts) - only
// this inner label span's text updates, so an update never clobbers the
// branch icon sitting beside it. Lives in the header rather than being
// gated behind the Drafts page itself for the same reason Start/Stop
// preview live there (pws-898q): which draft you're on is a global,
// not-page-scoped concern.
const headerDraftIndicatorMenu = document.getElementById("header-draft-indicator-menu");
const headerDraftIndicator = document.getElementById("header-draft-indicator");
const headerDraftIndicatorLabel = document.getElementById("header-draft-indicator-label");
const headerDraftIndicatorDirtyPencil = document.getElementById("header-draft-indicator-dirty-pencil");

// Editor page keeps this a plain "go to Drafts" link - its own draft-mode-
// banner (pws-662d.7) already surfaces Review&checkpoint/Publish right
// below it, so the dropdown would be redundant clutter there. Everywhere
// else it's the real menu. One element, not two swapped via display:
// intercepted here (fires before menus.js's document-level delegated
// handler, since this listener sits on the target itself) and
// stopPropagation'd on the Editor page only, so the generic .menu>button
// toggle never sees that click.
let currentMainPage = "editor";
document.addEventListener("beedance:page-changed", (e) => {
  currentMainPage = e.detail.page;
});

headerDraftIndicator.addEventListener("click", (e) => {
  if (currentMainPage === "editor") {
    e.preventDefault();
    e.stopPropagation();
    showAppMainPage("drafts");
  }
});

document.getElementById("header-draft-review-item").addEventListener("click", () => {
  document.getElementById("editor-review-open").click();
});
document.getElementById("header-draft-publish-item").addEventListener("click", () => {
  document.getElementById("draft-publish-button").click();
});
document.getElementById("header-draft-goto-item").addEventListener("click", (e) => {
  e.preventDefault();
  showAppMainPage("drafts");
});

// Third pill state (alongside plain-main/.on-draft): actively reviewing.
// A separate element (not a 3rd state on the same <a>) swapped in via
// display, same "normal vs. reviewing, toggle two elements" pattern this
// file already uses for localDraftsNormal/ReviewActive and reviewPrNormal/
// ReviewActive - global, not Reviews-page-specific, same reasoning as the
// draft indicator itself living in the header rather than gated to one page.
const headerReviewIndicator = document.getElementById("header-review-indicator");
const headerReviewIndicatorLabel = document.getElementById("header-review-indicator-label");
const headerReviewGotoItem = document.getElementById("header-review-goto-item");
document.getElementById("header-review-github-item").addEventListener("click", () => {
  if (reviewModeActive) window.__TAURI__.shell.open(reviewModeActive.url);
});
document.getElementById("header-review-exit-item").addEventListener("click", () => {
  exitReviewMode();
});
headerReviewGotoItem.addEventListener("click", (e) => {
  e.preventDefault();
  showAppMainPage("reviews");
});
// Hidden on the Reviews page itself - already there, nowhere to "go to".
document.addEventListener("beedance:page-changed", (e) => {
  headerReviewGotoItem.style.display = e.detail.page === "reviews" ? "none" : "flex";
});
const localDraftsNormal = document.getElementById("local-drafts-normal");
const localDraftsReviewActive = document.getElementById("local-drafts-review-active");
const localDraftsReviewActiveMessage = document.getElementById("local-drafts-review-active-message");

// A permanent section of its own on the Drafts page (beside Switch draft and
// Review changes), not nested inside either - found the hard way that
// nesting it two levels deep (the old modal) made it hard to discover at all.
const reviewPrNormal = document.getElementById("review-pr-normal");
const reviewPrReviewActive = document.getElementById("review-pr-review-active");
const reviewPrReviewActiveMessage = document.getElementById("review-pr-review-active-message");
const reviewPrGithubLink = document.getElementById("review-pr-github-link");
const reviewPrList = document.getElementById("review-pr-list");
const reviewPrStatus = document.getElementById("review-pr-status");
const reviewPrApprove = document.getElementById("review-pr-approve");
const reviewPrApproveStatus = document.getElementById("review-pr-approve-status");
// The read-only "what's changed" diff shown while reviewing - same list+diff
// pattern as the Review changes card, but diffing the checked-out PR branch
// against the live branch (review_changed_files/review_diff_for_file),
// never the working tree (git_changed_files/git_diff_for_file) - a freshly
// checked-out branch has nothing uncommitted to show there at all.
const reviewPrDiffList = document.getElementById("review-pr-diff-list");
const reviewPrDiffContent = document.getElementById("review-pr-diff-content");
const reviewPrFeedbackList = document.getElementById("review-pr-feedback-list");
const reviewPrFeedbackListStatus = document.getElementById("review-pr-feedback-list-status");
const reviewPrFeedbackText = document.getElementById("review-pr-feedback-text");
const reviewPrFeedbackStatus = document.getElementById("review-pr-feedback-status");
let reviewPrDiffFiles = [];
let reviewPrDiffSelected = null;

// Reuses github_list_feedback_for_current_draft (pws-662d.4) unchanged -
// entering review mode already checks out this PR's own branch, so
// "current draft" and "the PR being reviewed" are the same branch here.
const refreshReviewPrFeedback = async () => {
  reviewPrFeedbackListStatus.textContent = "";
  try {
    renderFeedbackItems(reviewPrFeedbackList, await invoke("github_list_feedback_for_current_draft"));
  } catch (err) {
    reviewPrFeedbackList.innerHTML = "";
    reviewPrFeedbackListStatus.textContent = String(err);
  }
};

// Same reasoning as reviewModeLink below - target="_blank" doesn't reliably
// open the system browser from inside this app's webview.
reviewPrGithubLink.addEventListener("click", (e) => {
  e.preventDefault();
  if (reviewPrGithubLink.href && reviewPrGithubLink.href !== "#" && !reviewPrGithubLink.href.endsWith("/#")) {
    window.__TAURI__.shell.open(reviewPrGithubLink.href);
  }
});

const reviewModeBanner = document.getElementById("review-mode-banner");
const reviewModeHeaderBadge = document.getElementById("review-mode-header-badge");
const reviewModeMessage = document.getElementById("review-mode-message");
const reviewModeLink = document.getElementById("review-mode-link");
// Same reasoning as settings.js's help link - target="_blank" doesn't
// reliably open the system browser from inside this app's webview.
reviewModeLink.addEventListener("click", (e) => {
  e.preventDefault();
  if (reviewModeLink.href && reviewModeLink.href !== "#" && !reviewModeLink.href.endsWith("/#")) {
    window.__TAURI__.shell.open(reviewModeLink.href);
  }
});

// reviewModeActive itself lives in editor-core.js (see its own comment for
// why) - Sean's call: reviewing someone else's work should never risk
// accidentally editing it, so this disables every content-mutating control
// in the app, not just the editor textarea itself. fmt-date/fmt-tags are
// deliberately NOT in this list - content-editing.js's own
// updateSectionAwareToolbar composes reviewModeActive with its section
// check for those two, so this list doesn't fight it over the same buttons.
const REVIEW_MODE_DISABLED_IDS = [
  "save",
  "rename-content",
  "delete-content",
  "new-post",
  "new-page",
  "review-changes-commit",
  "review-changes-push",
  "draft-publish-button",
  "local-drafts-new-confirm",
  "fmt-bold",
  "fmt-italic",
  "fmt-code",
  "fmt-link",
  "fmt-h2",
  "fmt-h3",
  "fmt-quote",
  "fmt-ul",
  "fmt-ol",
  "fmt-image",
  "fmt-image-url",
  "frontmatter-edit-open",
];

const applyReviewModeUI = () => {
  const active = !!reviewModeActive;
  editorEl.readOnly = active;
  document.getElementById("frontmatter-raw").readOnly = active;
  for (const id of REVIEW_MODE_DISABLED_IDS) {
    const el = document.getElementById(id);
    if (el) el.disabled = active;
  }
  // fmt-date/fmt-tags (and images.js's alignment toolbar) all key off this
  // same event for their own active-tab-dependent state - re-dispatching it
  // here means they recompute immediately on every review-mode transition,
  // not just on the next actual tab switch (which may not always follow
  // immediately - see updateSectionAwareToolbar's own comment).
  document.dispatchEvent(new Event("beedance:tab-changed"));
  localDraftsNormal.style.display = active ? "none" : "block";
  localDraftsReviewActive.style.display = active ? "block" : "none";
  reviewPrNormal.style.display = active ? "none" : "block";
  reviewPrReviewActive.style.display = active ? "block" : "none";
  reviewModeBanner.style.display = active ? "flex" : "none";
  // Broad, ambient signal (a frame around the whole window, a badge next
  // to the app's own title) so read-only mode is obvious regardless of
  // which part of the screen you're looking at - the banner alone was easy
  // to miss.
  document.body.classList.toggle("review-mode-active", active);
  reviewModeHeaderBadge.style.display = active ? "inline-block" : "none";
  headerDraftIndicatorMenu.style.display = active ? "none" : "inline-block";
  headerReviewIndicator.style.display = active ? "inline-block" : "none";
  if (active) {
    const message = `Reviewing PR #${reviewModeActive.number}: "${reviewModeActive.title}" by ${reviewModeActive.authorLogin}.`;
    localDraftsReviewActiveMessage.textContent = message;
    reviewPrReviewActiveMessage.textContent = message;
    reviewModeMessage.textContent = message + " Read only - editing is disabled.";
    reviewModeLink.href = reviewModeActive.url;
    reviewPrGithubLink.href = reviewModeActive.url;
    reviewPrApproveStatus.textContent = "Done reading and commenting?";
    reviewPrApprove.disabled = false;
    reviewPrFeedbackText.value = "";
    reviewPrFeedbackStatus.textContent = "";
    // Reset to the normal banner every time review mode is freshly entered
    // - otherwise a PREVIOUS review session ending in the "published while
    // reviewing" state would still be showing on the NEXT one, for an
    // entirely different PR.
    reviewPrBannerNormal.style.display = "flex";
    reviewPrBannerPublished.style.display = "none";
    refreshReviewPrDiff().catch((err) => showError(err));
    refreshReviewPrFeedback().catch((err) => showError(err));
    // Otherwise the header pill keeps showing whatever branch was current
    // before entering review mode until something else happens to call
    // refreshLocalDrafts (e.g. navigating to Drafts) - Sean: "the branch
    // picker doesn't change." updateBranchIndicator ignores its argument
    // entirely when reviewModeActive is set, so no real branch list is
    // needed here. Exiting doesn't need the same call - exitReviewMode
    // already ends with a real refreshLocalDrafts() that updates this from
    // actual branch data.
    updateBranchIndicator();
  }
};

reviewPrApprove.addEventListener("click", async () => {
  if (!reviewModeActive) return;
  reviewPrApproveStatus.textContent = "Submitting approval...";
  reviewPrApprove.disabled = true;
  try {
    await invoke("github_approve_pull_request", { prNumber: reviewModeActive.number });
    reviewPrApproveStatus.textContent = "Approved.";
  } catch (err) {
    reviewPrApprove.disabled = false;
    reviewPrApproveStatus.textContent = "Done reading and commenting?";
    showError(describeGitError(err));
  }
});

const describeDrift = (drift) => {
  if (!drift.liveBranch) return "No live-site branch detected yet.";
  if (!drift.hasRemote) {
    return `Live site (${drift.liveBranch}): no remote connected yet - set one up in Settings → GitHub sync.`;
  }
  if (drift.ahead === 0 && drift.behind === 0) {
    return `Live site (${drift.liveBranch}): up to date with the remote.`;
  }
  const parts = [];
  if (drift.behind > 0) parts.push(`${drift.behind} commit${drift.behind === 1 ? "" : "s"} behind`);
  if (drift.ahead > 0) parts.push(`${drift.ahead} commit${drift.ahead === 1 ? "" : "s"} ahead of`);
  return `Live site (${drift.liveBranch}): ${parts.join(" and ")} the remote.`;
};

let isOnLiveBranch = false;

const updateBranchIndicator = (branches) => {
  if (reviewModeActive) {
    headerReviewIndicatorLabel.textContent = `Reviewing PR #${reviewModeActive.number}`;
    // Review mode means read-only review of someone ELSE's draft, not
    // editing your own - the Editor banner's actions (checkpoint, publish)
    // don't apply, so it stays hidden the same way it does on "main".
    editorDraftBanner.style.display = "none";
    return;
  }
  const current = branches.find((b) => b.isCurrent);
  // "main" (the live site) is the calm/neutral state - the pill only pops
  // for anything else, per Sean's repeated ask for the current draft to be
  // "more visually obvious" when it's NOT main.
  const onLive = !current || current.isLive;
  // Cached at module scope (pws-4g2n) so the checkpoint/push handlers can
  // check "am I on the live branch right now" without their own round-trip -
  // this already runs on every branch-affecting action, so it's never stale
  // by more than that.
  isOnLiveBranch = onLive;
  // pws-jod6 - "main" means nothing to non-engineers; kept in parentheses
  // (not fully hidden) so anyone who does know git still sees the real
  // branch name.
  headerDraftIndicatorLabel.textContent = current ? (current.isLive ? "Live (main)" : current.name) : "…";
  headerDraftIndicator.classList.toggle("on-draft", !onLive);

  editorDraftBanner.style.display = onLive ? "none" : "flex";
  if (!onLive) {
    headerDraftIndicator.classList.remove("on-main-dirty");
    headerDraftIndicatorDirtyPencil.style.display = "none";
    headerDraftIndicator.title = "Currently on a draft, not the live site - click to switch, review, or sync";
    editorDraftBannerName.textContent = current.name;
    editorBannerStatus.textContent = "";
    editorBannerStatus.classList.remove("status-success", "status-error");
    refreshDraftFeedback();
    // Also keeps the Publish buttons' de-emphasized-while-uncheckpointed
    // state current without requiring the Review & checkpoint modal to be
    // opened first - see refreshReviewChanges/setPublishButtonsEmphasis.
    refreshReviewChanges();
  } else {
    // pws-jod6's dirty state: uncommitted changes directly on the live
    // branch (not a draft) is a riskier, materially different situation
    // than a clean synced live site - best-effort, never blocks the pill
    // from showing something if this fails.
    invoke("git_changed_files")
      .then((files) => {
        const dirty = files.length > 0;
        headerDraftIndicator.classList.toggle("on-main-dirty", dirty);
        headerDraftIndicatorDirtyPencil.style.display = dirty ? "inline-flex" : "none";
        headerDraftIndicator.title = dirty
          ? "You're editing the live site directly - these changes aren't in a draft. Pushing sends them to the internet directly."
          : "You're on the live site, not a draft.";
      })
      .catch(() => {});
  }
};

// Unifies pws-662d.6's "Clean up this draft" (externally-published case)
// with pws-662d.9's general "delete a stale draft I'm never going to
// publish" - the same action (delete the local branch) either way, just
// reached via the same kebab regardless of why. Confirm wording differs
// depending on whether there's real unpublished work to lose.
const deleteDraft = async (branchName, prState) => {
  const published = prState && prState.status === "published";
  const message = published
    ? "Already published on GitHub - there's nothing left to publish from this draft. Deleting it just removes the local copy."
    : "This draft was never published - it has changes that only exist here. Deleting it can't be undone.";
  const proceed = await askConfirm("Delete this draft?", message, "Delete");
  if (!proceed) return;
  try {
    await invoke("git_delete_local_branch", { branch: branchName });
    await refreshLocalDrafts();
  } catch (err) {
    showError(err);
  }
};

const renderLocalDraftsList = (branches, prStates) => {
  localDraftsList.innerHTML = "";
  for (const branch of branches) {
    const row = document.createElement("div");
    row.className = "review-row" + (branch.isCurrent ? " active" : "");
    row.appendChild(makeIcon("branch", "review-row-status-icon"));
    const label = document.createElement("span");
    label.className = "review-row-path";
    // pws-jod6 - same "Live (main)" relabeling as the header pill.
    label.textContent = branch.isLive ? `Live (${branch.name})` : branch.name;
    row.appendChild(label);

    const prState = prStates.get(branch.name);
    if (!branch.isCurrent && !branch.isLive && prState && prState.status === "published") {
      const badge = document.createElement("span");
      badge.className = "draft-external-badge";
      badge.title = `Pull request #${prState.number} was already merged on GitHub - nothing left to publish from here.`;
      badge.appendChild(makeIcon("check"));
      badge.appendChild(document.createTextNode("Published"));
      row.appendChild(badge);
    }

    const status = document.createElement("span");
    status.className = "review-row-status";
    status.textContent = branch.isCurrent ? "current" : "";
    row.appendChild(status);

    // Neither the draft you're actively on nor the live branch itself can
    // be deleted (git.rs's own git_delete_local_branch refuses both too -
    // this is just the UI not offering what the backend would reject).
    if (!branch.isCurrent && !branch.isLive) {
      const menu = document.createElement("div");
      menu.className = "menu";
      menu.style.marginLeft = "auto";
      const kebab = document.createElement("button");
      kebab.type = "button";
      kebab.className = "secondary btn-icon";
      kebab.title = "More actions";
      kebab.appendChild(makeIcon("kebab"));
      const dropdown = document.createElement("div");
      dropdown.className = "menu-dropdown";
      const deleteItem = document.createElement("button");
      deleteItem.type = "button";
      // Published: cleaning up something already safely merged, not a risky
      // action - danger red would overstate the stakes. Unpublished: real,
      // unrecoverable data loss, so it keeps the danger color.
      const isPublished = prState && prState.status === "published";
      deleteItem.style.color = isPublished ? "var(--success)" : "var(--danger)";
      deleteItem.appendChild(makeIcon("trash"));
      deleteItem.appendChild(document.createTextNode("Delete this draft…"));
      deleteItem.addEventListener("click", () => deleteDraft(branch.name, prState));
      dropdown.appendChild(deleteItem);
      menu.append(kebab, dropdown);
      row.appendChild(menu);
    }

    if (!branch.isCurrent) {
      // The kebab's own click needs to reach menus.js's document-level
      // delegated open/close handler unimpeded (stopPropagation here would
      // block that too, not just this row's switchDraft) - bailing out
      // early based on where the click actually landed is simpler than
      // fighting over propagation with a handler several ancestors away.
      row.addEventListener("click", (e) => {
        if (e.target.closest(".menu")) return;
        switchDraft(branch.name);
      });
    }
    localDraftsList.appendChild(row);
  }
};

// Branches on GitHub with no local branch of the same name yet - a plain
// clone already brings all of them down as refs/remotes/origin/* (confirmed
// directly against a real 5-branch repo, not assumed), this just never
// surfaced that. "Check out" fetches+checks it out as a real local draft
// (git_checkout_remote_branch, already used by the Reviews flow) - normal
// editing afterward, not read-only review mode, since this is YOUR OWN
// branch to pick back up, not someone else's PR to look at.
const renderRemoteBranchesList = (branches) => {
  remoteBranchesSection.style.display = branches.length > 0 ? "block" : "none";
  remoteBranchesList.innerHTML = "";
  for (const name of branches) {
    const row = document.createElement("div");
    row.className = "review-row";
    row.appendChild(makeIcon("branch", "review-row-status-icon"));
    const label = document.createElement("span");
    label.className = "review-row-path";
    label.textContent = name;
    row.appendChild(label);

    const checkoutButton = document.createElement("button");
    checkoutButton.type = "button";
    checkoutButton.className = "secondary";
    checkoutButton.style.marginLeft = "auto";
    checkoutButton.textContent = "Check out";
    checkoutButton.addEventListener("click", () => checkoutRemoteBranch(name));
    row.appendChild(checkoutButton);
    remoteBranchesList.appendChild(row);
  }
};

const checkoutRemoteBranch = async (name) => {
  const proceed = await askConfirm(
    "Check out this branch?",
    `Bring "${name}" down from GitHub and switch to it? Open tabs close and reload from that branch.`,
    "Check out"
  );
  if (!proceed) return;
  localDraftsStatus.textContent = "Checking out...";
  try {
    if (activeTab) {
      cancelTabAutosave(activeTab);
      await invoke("write_file", {
        path: activeTab,
        content: activeTabFullContent(),
        datetime: nowForZola(),
        author: currentAuthorName,
      });
    }
    if (!(await ensureNoUncheckpointedChanges())) {
      localDraftsStatus.textContent = "";
      return;
    }
    await invoke("git_checkout_remote_branch", { branch: name });
    closeAllTabsQuietly();
    await refreshFileList();
    if (fileSelect.value) await openTab(fileSelect.value);
    localDraftsStatus.textContent = "Checked out.";
    await refreshLocalDrafts();
    refreshDraftFeedback();
    refreshDraftPrState();
  } catch (err) {
    localDraftsStatus.textContent = "";
    showError(describeGitError(err));
  }
};

const refreshLocalDrafts = async () => {
  try {
    const [branches, prStateList, remoteBranches] = await Promise.all([
      invoke("git_list_local_branches"),
      // Best-effort - no remote/token configured yet is normal early on,
      // and shouldn't block the draft list itself from rendering. An empty
      // map just means every row falls back to the "real loss" delete
      // wording, which is the safer default anyway.
      invoke("github_list_draft_pr_states").catch(() => []),
      // Also best-effort - a repo with no remote configured yet (or not
      // using GitHub) just shows no remote-branches section, same spirit.
      invoke("git_list_remote_branches").catch(() => []),
    ]);
    const prStates = new Map(prStateList.map((s) => [s.branch, s]));
    renderLocalDraftsList(branches, prStates);
    renderRemoteBranchesList(remoteBranches);
    updateBranchIndicator(branches);
  } catch (err) {
    localDraftsStatus.textContent = "ERROR: " + err;
  }
  localDraftsDriftStatus.textContent = "Checking the live site for updates...";
  try {
    const drift = await invoke("git_check_main_drift");
    localDraftsDriftStatus.textContent = describeDrift(drift);
  } catch (err) {
    localDraftsDriftStatus.textContent = "Couldn't check the live site for updates: " + err;
  }
};

// Flushes the active tab's in-progress edits to disk first (matching
// rename_content's own flush-before-operating pattern) - otherwise
// switching branches would either silently carry uncommitted edits onto
// the new draft or lose them, depending on whether the target file
// happens to differ.

// Checking out a different branch fails hard (a raw git error) if ANY
// tracked file has changes that would be overwritten - not just the active
// tab's own edits. Autosave writes to disk immediately, which is a
// separate step from checkpointing (committing) - so a file edited earlier
// in this session, then left alone, can silently block a switch with no
// warning otherwise. Checked proactively, in the same plain checkpoint
// language this app already uses (see the Review changes card's own
// copy), rather than only reacting to git's own error after the fact -
// describeGitError (editor-core.js) still translates that raw error too,
// as a backstop for whatever slips past this check (e.g. a file changed
// outside the app in the moment between this check and the checkout
// itself). Call this AFTER flushing the active tab, not before - the
// flush's own write needs to already be on disk for this check to see it.
const ensureNoUncheckpointedChanges = async () => {
  const changed = await invoke("git_changed_files");
  if (changed.length === 0) return true;
  showError(formatUncheckpointedFilesMessage(changed.map((f) => f.path)));
  return false;
};


const switchDraft = async (name) => {
  const proceed = await askConfirm(
    "Switch drafts?",
    `Switch to "${name}"? Open tabs close and reload from that draft.`,
    "Switch"
  );
  if (!proceed) return;
  localDraftsStatus.textContent = "Switching...";
  try {
    if (activeTab) {
      // Cancels any pending debounced autosave for this tab first - it
      // would otherwise fire ~1.2s from now, after the checkout below,
      // and land on whatever branch happens to be checked out by then.
      // write_file itself is a no-op if nothing was actually typed (see
      // its own doc comment), so this is safe to call unconditionally.
      cancelTabAutosave(activeTab);
      await invoke("write_file", {
        path: activeTab,
        content: activeTabFullContent(),
        datetime: nowForZola(),
        author: currentAuthorName,
      });
    }
    if (!(await ensureNoUncheckpointedChanges())) {
      localDraftsStatus.textContent = "";
      return;
    }
    await invoke("git_checkout_branch", { branch: name });
    closeAllTabsQuietly();
    await refreshFileList();
    if (fileSelect.value) await openTab(fileSelect.value);
    localDraftsStatus.textContent = `Switched to "${name}".`;
    await refreshLocalDrafts();
    refreshDraftFeedback();
    refreshDraftPrState();
  } catch (err) {
    localDraftsStatus.textContent = "";
    showError(describeGitError(err));
  }
};

// Which GitHub login "mine" means, for filtering self-authored PRs out of
// the review list. The token's OWN identity (github_current_username, a
// real GitHub API call) is authoritative when a token is configured -
// trusting the separately hand-typed Settings field instead is exactly
// what let Sean's own PRs show up as reviewable ("review doesn't properly
// block my own PRs"): blank, stale, or mistyped, and the filter below
// silently does nothing. Falls back to that field only when there's no
// token to ask GitHub directly (listing still works unauthenticated).
const resolveMyGithubUsername = async () => {
  try {
    return (await invoke("github_current_username")) || currentGithubUsername || null;
  } catch {
    return currentGithubUsername || null;
  }
};

const renderPrList = (prs, myUsername) => {
  reviewPrList.innerHTML = "";
  const others = prs.filter((pr) => !myUsername || pr.authorLogin.toLowerCase() !== myUsername.toLowerCase());
  if (others.length === 0) {
    const empty = document.createElement("div");
    empty.style.cssText = "font-size: 12px; color: var(--muted);";
    empty.textContent = myUsername
      ? "No open pull requests from anyone else right now."
      : "No open pull requests right now. Set up a GitHub personal access token (Settings → GitHub sync) to filter out your own.";
    reviewPrList.appendChild(empty);
    return;
  }
  for (const pr of others) {
    const row = document.createElement("div");
    row.className = "review-row";
    row.appendChild(makeIcon("pull-request", "review-row-status-icon"));
    const label = document.createElement("span");
    label.className = "review-row-path";
    label.textContent = `#${pr.number} ${pr.title}`;
    const status = document.createElement("span");
    status.className = "review-row-status";
    status.textContent = pr.sameRepo ? `by ${pr.authorLogin}` : `by ${pr.authorLogin} (fork, unsupported)`;
    row.appendChild(label);
    row.appendChild(status);
    if (pr.sameRepo) {
      row.addEventListener("click", () => startReviewingPr(pr));
    } else {
      row.style.opacity = "0.6";
      row.style.cursor = "default";
    }
    reviewPrList.appendChild(row);
  }
};

// The read-only diff shown while actively reviewing a PR - same list+diff
// pattern as the Review changes card, but against review_changed_files/
// review_diff_for_file (the checked-out branch vs. the live branch), not
// git_changed_files/git_diff_for_file (the working tree vs. the index,
// which is empty right after a clean checkout - there's nothing
// "uncommitted" to show for someone else's already-committed draft).
const renderReviewPrDiffList = () => {
  reviewPrDiffList.innerHTML = "";
  if (reviewPrDiffFiles.length === 0) {
    const empty = document.createElement("div");
    empty.style.cssText = "font-size: 12px; color: var(--muted); padding: 6px;";
    empty.textContent = "This draft doesn't change anything yet.";
    reviewPrDiffList.appendChild(empty);
    return;
  }
  for (const file of reviewPrDiffFiles) {
    const row = document.createElement("div");
    row.className = `review-row status-${file.status}` + (file.path === reviewPrDiffSelected ? " active" : "");
    row.appendChild(makeIcon(REVIEW_STATUS_ICONS[file.status] || "doc", "review-row-status-icon"));
    const pathSpan = document.createElement("span");
    pathSpan.className = "review-row-path";
    pathSpan.textContent = file.path;
    const statusSpan = document.createElement("span");
    statusSpan.className = "review-row-status";
    statusSpan.textContent = REVIEW_STATUS_LABELS[file.status] || file.status;
    row.appendChild(pathSpan);
    row.appendChild(statusSpan);
    row.addEventListener("click", () => selectReviewPrDiffFile(file.path));
    reviewPrDiffList.appendChild(row);
  }
};

const selectReviewPrDiffFile = async (path) => {
  reviewPrDiffSelected = path;
  renderReviewPrDiffList();
  reviewPrDiffContent.textContent = "Loading...";
  try {
    reviewPrDiffContent.textContent = await invoke("review_diff_for_file", { path });
  } catch (err) {
    reviewPrDiffContent.textContent = "ERROR: " + err;
  }
};

const refreshReviewPrDiff = async () => {
  reviewPrDiffFiles = await invoke("review_changed_files");
  reviewPrDiffSelected = null;
  reviewPrDiffContent.textContent = "Select a file to see its changes.";
  renderReviewPrDiffList();
};

document.getElementById("review-pr-feedback-submit").addEventListener("click", async () => {
  const comment = reviewPrFeedbackText.value.trim();
  if (!comment) {
    reviewPrFeedbackStatus.textContent = "Write something first.";
    return;
  }
  if (!reviewModeActive) return;
  const body = reviewPrDiffSelected ? `On \`${reviewPrDiffSelected}\`:\n\n${comment}` : comment;
  reviewPrFeedbackStatus.textContent = "Posting...";
  try {
    await invoke("github_create_pr_comment", { prNumber: reviewModeActive.number, body });
    reviewPrFeedbackText.value = "";
    reviewPrFeedbackStatus.textContent = "Posted.";
    // Refetch rather than optimistically appending - matches how Manage
    // Tags already re-fetches its whole list after a change instead of
    // patching the DOM, and avoids showing a comment that may not have
    // actually posted (e.g. GitHub accepted it but something after this
    // point still failed).
    await refreshReviewPrFeedback();
  } catch (err) {
    reviewPrFeedbackStatus.textContent = "";
    showError(err);
  }
});

document.getElementById("review-pr-load").addEventListener("click", async () => {
  reviewPrList.innerHTML = "";
  reviewPrStatus.textContent = "Loading pull requests...";
  try {
    const [prs, myUsername] = await Promise.all([invoke("github_list_open_prs"), resolveMyGithubUsername()]);
    renderPrList(prs, myUsername);
    reviewPrStatus.textContent = "";
  } catch (err) {
    reviewPrStatus.textContent = "";
    showError(err);
  }
});

// Same flush-then-close-tabs pattern as switchDraft, plus entering
// review mode once the checkout succeeds.
const startReviewingPr = async (pr) => {
  // Backstop for whatever got the row rendered/clickable despite no token
  // being configured (reviewPrCard is hidden without one, so this
  // shouldn't normally be reachable) - same reasoning as
  // ensureNoUncheckpointedChanges: block up front with a clear message
  // rather than let Comment/Approve fail later with their own separate
  // errors.
  if (!(await hasGithubToken())) {
    showError(
      "Reviewing someone's draft needs a personal access token with \"Pull requests\" read and write " +
        "access (Settings → GitHub sync) - set one up first."
    );
    return;
  }
  // Defense in depth - the list itself already filters these out (see
  // resolveMyGithubUsername), but re-checking right before actually
  // switching onto the branch means a stale rendered list (or anything
  // else that slips a self-authored row through) still can't be used to
  // "review" your own work. GitHub's own approval endpoint already
  // refuses a self-approval server-side; this blocks the read-only entry
  // point too, not just the one action.
  const myUsername = await resolveMyGithubUsername();
  if (myUsername && pr.authorLogin.toLowerCase() === myUsername.toLowerCase()) {
    showError("That's your own pull request - review someone else's instead.");
    return;
  }
  const proceed = await askConfirm(
    "Review this pull request?",
    `Switch to "#${pr.number} ${pr.title}" by ${pr.authorLogin}? Open tabs close and reload read-only.`,
    "Review"
  );
  if (!proceed) return;
  reviewPrStatus.textContent = "Loading...";
  try {
    if (activeTab) {
      cancelTabAutosave(activeTab);
      await invoke("write_file", {
        path: activeTab,
        content: activeTabFullContent(),
        datetime: nowForZola(),
        author: currentAuthorName,
      });
    }
    if (!(await ensureNoUncheckpointedChanges())) {
      reviewPrStatus.textContent = "";
      return;
    }
    await invoke("git_checkout_remote_branch", { branch: pr.branch });
    closeAllTabsQuietly();
    setReviewModeActive({ number: pr.number, title: pr.title, authorLogin: pr.authorLogin, url: pr.url });
    applyReviewModeUI();
    await refreshFileList();
    if (fileSelect.value) await openTab(fileSelect.value);
    reviewPrStatus.textContent = "";
  } catch (err) {
    reviewPrStatus.textContent = "";
    showError(describeGitError(err));
  }
};

const exitReviewMode = async () => {
  localDraftsStatus.textContent = "Exiting review...";
  try {
    // Editing is disabled during review (readOnly), so this shouldn't
    // normally find anything - checked anyway for the same reason as
    // switchDraft/startReviewingPr: defense against whatever edge case
    // left something uncheckpointed, rather than surfacing a raw git error.
    if (!(await ensureNoUncheckpointedChanges())) {
      localDraftsStatus.textContent = "";
      return;
    }
    const branches = await invoke("git_list_local_branches");
    const live = branches.find((b) => b.isLive);
    if (live) {
      await invoke("git_checkout_branch", { branch: live.name });
    }
    closeAllTabsQuietly();
    setReviewModeActive(null);
    applyReviewModeUI();
    await refreshFileList();
    if (fileSelect.value) await openTab(fileSelect.value);
    localDraftsStatus.textContent = "";
    await refreshLocalDrafts();
  } catch (err) {
    localDraftsStatus.textContent = "";
    showError(describeGitError(err));
  }
};

document.getElementById("local-drafts-exit-review-inline").addEventListener("click", exitReviewMode);
document.getElementById("review-pr-exit-review-inline").addEventListener("click", exitReviewMode);
document.getElementById("review-mode-exit").addEventListener("click", exitReviewMode);

// The Switch-draft/Review-changes/Sync sections are now permanent
// Drafts-page content (not modals opened on demand) - loaded on
// page-changed below, same pattern as every other sidebar page's own list.
// Reviewing someone else's draft is a SEPARATE page (Reviews, below) - Sean,
// testing the two sharing one page: "its confusing even me testing, let
// alone someone new and non-technical."
const refreshDraftsPageForActiveSite = () => {
  refreshLocalDrafts();
  refreshDraftFeedback();
  refreshDraftPrState();
  reviewChangesCommitMsg.value = "";
  reviewChangesStatus.textContent = "";
  refreshReviewChanges().catch((err) => showError(err));
};

document.addEventListener("beedance:page-changed", (e) => {
  if (e.detail.page !== "drafts") return;
  refreshDraftsPageForActiveSite();
});

// Also re-run on a site switch itself (the sidebar's site selector), not
// just on navigating to the Drafts page - switching sites while Drafts was
// already the visible page never fired page-changed, so its branch/draft
// list kept showing the PREVIOUS site's data (see settings.js's identical
// fix for the same missing trigger).
document.addEventListener("beedance:site-changed", refreshDraftsPageForActiveSite);

document.getElementById("drafts-page-reviews-link").addEventListener("click", (e) => {
  e.preventDefault();
  showAppMainPage("reviews");
});

document.addEventListener("beedance:page-changed", (e) => {
  if (e.detail.page !== "reviews") return;
  if (!reviewModeActive) {
    // Only relevant in the "normal" (not actively reviewing) state - the
    // list this loads is hidden while reviewModeActive anyway.
    updateReviewPrAvailability().catch((err) => showError(err));
    return;
  }
  // Someone (Sean, as repo admin) may have published this exact draft
  // directly on GitHub while it was open for review - checked here rather
  // than polling, since revisiting the Reviews page while still reviewing
  // is already the natural "catch me up" moment (pws-662d.6). current_branch
  // during review mode IS the PR's own branch (that's what entering review
  // mode checks out), so this is the same per-current-branch lookup the
  // Drafts page's Sync card already uses, reused as-is.
  checkReviewedPrStillOpen().catch((err) => showError(err));
});

// Swaps the amber "still reviewing" banner for a green "published while you
// were reviewing it" notice - a live-session interrupt, not a permanent
// list state (someone else's PR closing elsewhere just drops off the list
// on next refresh instead, no lingering badge - a different case, see
// updateReviewPrAvailability/renderPrList).
const reviewPrBannerNormal = document.getElementById("review-pr-banner-normal");
const reviewPrBannerPublished = document.getElementById("review-pr-banner-published");
document.getElementById("review-pr-exit-review-published").addEventListener("click", exitReviewMode);

const checkReviewedPrStillOpen = async () => {
  const state = await invoke("github_current_draft_pr_state");
  if (state.status === "published") {
    reviewPrBannerNormal.style.display = "none";
    reviewPrBannerPublished.style.display = "flex";
  }
};

const reviewPrNoTokenNotice = document.getElementById("review-pr-no-token-notice");
const reviewPrCard = document.getElementById("review-pr-card");

// Listing open PRs technically works unauthenticated (rate-limited), but
// the whole point of reviewing here is leaving feedback or approving,
// which both hard-require a token (github.rs's github_api_post refuses
// outright with no token) - letting someone get partway into a read-only
// checkout only to hit a wall on Comment/Approve is worse than not
// offering the interface at all. Sean: "I feel like we should block even
// the review interface when the PAT isn't set up yet."
const hasGithubToken = async () => !!(await invoke("get_git_auth_config")).token;

const updateReviewPrAvailability = async () => {
  const available = await hasGithubToken();
  reviewPrNoTokenNotice.style.display = available ? "none" : "block";
  reviewPrCard.style.display = available ? "block" : "none";
  if (available) document.getElementById("review-pr-load").click();
  return available;
};

const createNewDraft = async () => {
  const name = localDraftsNewName.value.trim();
  if (!name) {
    localDraftsStatus.textContent = "Enter a name for the new draft first.";
    return;
  }
  localDraftsStatus.textContent = "Creating...";
  try {
    if (activeTab) {
      cancelTabAutosave(activeTab);
      await invoke("write_file", {
        path: activeTab,
        content: activeTabFullContent(),
        datetime: nowForZola(),
        author: currentAuthorName,
      });
    }
    await invoke("start_draft", { name });
    localDraftsNewName.value = "";
    closeAllTabsQuietly();
    await refreshFileList();
    if (fileSelect.value) await openTab(fileSelect.value);
    localDraftsStatus.textContent = "New draft created.";
    await refreshLocalDrafts();
    refreshDraftFeedback();
    refreshDraftPrState();
  } catch (err) {
    localDraftsStatus.textContent = "";
    showError(err);
  }
};

document.getElementById("local-drafts-new-confirm").addEventListener("click", createNewDraft);
localDraftsNewName.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    createNewDraft();
  }
});

// File menu's "Revert to Live (main)..." - the direct fix for accidentally
// editing straight on main (or a draft gone wrong) and wanting to back out
// cleanly: a real `git reset --hard` to whatever branch is live, discarding
// EVERY change on the current branch, committed or not - not a per-file
// discard like Review Changes' own trash icon. Destructive and has no undo
// of its own, so this is the one git-workflow.js action gated by a plain
// askConfirm rather than the 3-way live-save warning (that warning is about
// whether to proceed with SAVING toward main, a different question).
document.getElementById("revert-to-live").addEventListener("click", async () => {
  const proceed = await askConfirm(
    "Revert to Live (main)?",
    "Discards every change on this branch back to the live site - any uncommitted edits AND any checkpoints " +
      "this branch has that Live doesn't. This can't be undone.",
    "Revert"
  );
  if (!proceed) return;
  try {
    if (activeTab) cancelTabAutosave(activeTab);
    closeAllTabsQuietly();
    await invoke("reset_to_live");
    await refreshFileList();
    if (fileSelect.value) await openTab(fileSelect.value);
  } catch (err) {
    showError(describeGitError(err));
  }
});

// Review changes: a real changed-file list (from git_changed_files)
// instead of the raw "git status" text the debug tools section already
// shows - a non-technical author has no reason to read porcelain codes.
// A permanent Drafts-page section now, not a modal - see pws-662d.2.
const reviewChangesList = document.getElementById("review-changes-list");
const reviewChangesDiff = document.getElementById("review-changes-diff");
const reviewChangesStatus = document.getElementById("review-changes-status");
const reviewChangesCommitMsg = document.getElementById("review-changes-commit-msg");
// Separate from reviewChangesStatus - Commit's own status sits with the
// Review changes card it belongs to; Sync (pull/push) gets its own line in
// the Sync card instead of a message appearing in a different card than
// the buttons that produced it.
const reviewSyncStatus = document.getElementById("review-sync-status");
const reviewSyncLink = document.getElementById("review-sync-pr-link");
const reviewChangesPullButton = document.getElementById("review-changes-pull");
const reviewChangesPushButton = document.getElementById("review-changes-push");
let reviewChangesFiles = [];
let reviewChangesSelected = null;

// Same reasoning as reviewModeLink/reviewPrGithubLink - target="_blank"
// doesn't reliably open the system browser from inside this app's webview.
reviewSyncLink.addEventListener("click", (e) => {
  e.preventDefault();
  if (reviewSyncLink.href && reviewSyncLink.href !== "#" && !reviewSyncLink.href.endsWith("/#")) {
    window.__TAURI__.shell.open(reviewSyncLink.href);
  }
});

// The Sync card's status is the current draft's actual PR state (none/
// open/published/closed), not a one-time toast left over from the last
// time Get latest/Send changes was clicked - pws-662d.2's "persistent,
// not a one-time toast" ask. Reuses github_current_draft_pr_state, the
// same open-PR-for-this-branch lookup pws-662d.6 needs for detecting a
// publish that happened outside the app - one piece of state, shown here
// and (once .6 lands) wherever else it matters, not two things to keep in
// sync separately.
const refreshDraftPrState = async () => {
  try {
    const state = await invoke("github_current_draft_pr_state");
    reviewSyncStatus.classList.remove("status-success", "status-error");
    if (state.status === "open") {
      reviewSyncStatus.textContent = `Pull request #${state.number} is up for review.`;
      reviewSyncStatus.classList.add("status-success");
    } else if (state.status === "published") {
      reviewSyncStatus.textContent = `Published - pull request #${state.number} was merged.`;
      reviewSyncStatus.classList.add("status-success");
    } else if (state.status === "closed") {
      reviewSyncStatus.textContent = `Pull request #${state.number} was closed without merging.`;
      reviewSyncStatus.classList.add("status-error");
    } else {
      reviewSyncStatus.textContent = "Not sent yet.";
    }
    reviewSyncLink.style.display = state.url ? "inline" : "none";
    reviewSyncLink.href = state.url || "#";
  } catch (err) {
    reviewSyncStatus.classList.remove("status-success");
    reviewSyncStatus.classList.add("status-error");
    reviewSyncStatus.textContent = String(err);
    reviewSyncLink.style.display = "none";
  }
};

const PUBLISH_BUTTON_IDS = ["draft-publish-button", "editor-publish-open", "editor-feedback-modal-publish"];

// De-emphasized (swapped to the plain "secondary" style), not disabled -
// Sean: publishing while there are uncheckpointed changes left behind is
// a real, intentional thing someone might still want to do (the confirm
// dialog below is the actual guard, this is just so the button doesn't
// look like the obviously-right next step while work is still in
// progress). Driven by refreshReviewChanges, the one place that already
// fetches the current uncheckpointed-files list.
const setPublishButtonsEmphasis = (hasUncheckpointedChanges) => {
  for (const id of PUBLISH_BUTTON_IDS) {
    document.getElementById(id).classList.toggle("secondary", hasUncheckpointedChanges);
  }
};

// Same capped-list rendering as editor-core.js's formatUncheckpointedFilesMessage,
// but a different tail - that one describes a BLOCKED action ("checkpoint
// them, then try again"); this one describes publishing anyway, so saying
// the same thing would misdescribe what happens if you proceed.
const describeUnpublishedChanges = (changedFiles) => {
  if (changedFiles.length === 0) {
    return "Merge this draft into the live site? Anyone can see it there immediately afterward.";
  }
  const paths = changedFiles.map((f) => f.path);
  const listed = paths.slice(0, 10).map((p) => `  - ${p}`).join("\n");
  const overflow = paths.length > 10 ? `\n  ...and ${paths.length - 10} more` : "";
  const plural = paths.length === 1 ? "has" : "have";
  return (
    `${paths.length} file${paths.length === 1 ? "" : "s"} ${plural} changes that haven't been checkpointed ` +
    `yet:\n\n${listed}${overflow}\n\nThose won't be included - only what's already checkpointed gets ` +
    `published. Merge the rest of this draft into the live site anyway?`
  );
};

// pws-662d.5 - the simple case only. Author-only and conflict-fallback are
// both enforced server-side (github_publish_current_draft), not just by
// whichever button is hidden from a reviewer - this just surfaces whatever
// that command decides, success or not. Shared by the Drafts page's own
// Publish card, the Editor banner's Publish button, and the Feedback
// modal's own Publish footer button (pws-662d.7) - one real action, three
// entry points, not three separate implementations.
const publishCurrentDraft = async (statusEl) => {
  let changedFiles = [];
  try {
    changedFiles = await invoke("git_changed_files");
  } catch {
    // Best-effort - if this fails, fall back to the plain confirm below
    // rather than blocking Publish entirely over a secondary check.
  }
  const proceed = await askConfirm("Publish this draft?", describeUnpublishedChanges(changedFiles), "Publish");
  if (!proceed) return;
  statusEl.classList.remove("status-success", "status-error");
  statusEl.textContent = "Publishing...";
  try {
    statusEl.textContent = await invoke("github_publish_current_draft");
    statusEl.classList.add("status-success");
    // The Sync card's own persistent state covers the same PR - keep both
    // in sync immediately rather than leaving it saying "open" right next
    // to this saying "Published" until something else happens to refresh it.
    await refreshDraftPrState();
  } catch (err) {
    statusEl.textContent = String(err);
    statusEl.classList.add("status-error");
  }
};

const wirePublishButton = (buttonId, statusEl) => {
  const button = document.getElementById(buttonId);
  button.addEventListener("click", async () => {
    button.disabled = true;
    await publishCurrentDraft(statusEl);
    button.disabled = false;
  });
};

wirePublishButton("draft-publish-button", draftPublishStatus);
wirePublishButton("editor-publish-open", editorBannerStatus);
wirePublishButton("editor-feedback-modal-publish", editorBannerStatus);

const REVIEW_STATUS_LABELS = {
  modified: "Modified",
  added: "Added",
  deleted: "Deleted",
  renamed: "Renamed",
  untracked: "New",
};

const REVIEW_STATUS_ICONS = {
  modified: "pencil",
  added: "doc-post",
  deleted: "trash",
  renamed: "doc",
  untracked: "doc-post",
};

// Discarding is a real, irreversible loss of whatever that file's own
// uncommitted edits were - Sean: "we're gonna need a way to revert
// uncommitted files", the diff view had no way to back out of an edit
// short of retyping it by hand. Confirmed per-file rather than offering a
// blanket "discard everything" - less to lose in one click, and a rename
// is explicitly unsupported here (git_discard_file's own doc comment).
const discardReviewChangesFile = async (path) => {
  const proceed = await askConfirm(
    "Discard changes?",
    `Discard every uncommitted change to "${path}"? This can't be undone.`,
    "Discard"
  );
  if (!proceed) return;
  try {
    await invoke("git_discard_file", { path });
    if (path === reviewChangesSelected) reviewChangesSelected = null;
    // If this file is also open as a tab, its in-memory buffer still has
    // the just-discarded edit - left alone, the NEXT autosave (or even just
    // switching branches, which flushes the active tab first) would
    // silently write that stale content right back to disk, making the
    // discard look like it never took effect.
    await reloadTabFromDisk(path);
    await refreshReviewChanges();
  } catch (err) {
    showError(err);
  }
};

// The bulk version of the per-file discard above - every uncommitted
// change on the current branch, not just one file, while keeping whatever
// has already been checkpointed (unlike "Revert to Live", which also
// throws away local commits). Closes/reopens every tab rather than
// reloading each one individually - several could be stale at once here.
const discardAllChanges = async () => {
  const proceed = await askConfirm(
    "Discard all changes?",
    "Discard every uncommitted change on this branch? Checkpoints already made are kept. This can't be undone.",
    "Discard all"
  );
  if (!proceed) return;
  try {
    if (activeTab) cancelTabAutosave(activeTab);
    closeAllTabsQuietly();
    await invoke("discard_all_changes");
    reviewChangesSelected = null;
    await refreshFileList();
    if (fileSelect.value) await openTab(fileSelect.value);
    await refreshReviewChanges();
  } catch (err) {
    showError(describeGitError(err));
  }
};

document.getElementById("review-changes-discard-all").addEventListener("click", discardAllChanges);

const renderReviewChangesList = () => {
  reviewChangesList.innerHTML = "";
  if (reviewChangesFiles.length === 0) {
    const empty = document.createElement("div");
    empty.style.cssText = "font-size: 12px; color: var(--muted); padding: 6px;";
    empty.textContent = "No changes since the last checkpoint.";
    reviewChangesList.appendChild(empty);
    return;
  }
  const isReviewing = reviewModeActive != null;
  for (const file of reviewChangesFiles) {
    const row = document.createElement("div");
    row.className = `review-row status-${file.status}` + (file.path === reviewChangesSelected ? " active" : "");
    row.appendChild(makeIcon(REVIEW_STATUS_ICONS[file.status] || "doc", "review-row-status-icon"));
    const pathSpan = document.createElement("span");
    pathSpan.className = "review-row-path";
    pathSpan.textContent = file.path;
    const statusSpan = document.createElement("span");
    statusSpan.className = "review-row-status";
    statusSpan.textContent = REVIEW_STATUS_LABELS[file.status] || file.status;
    row.appendChild(pathSpan);
    row.appendChild(statusSpan);

    const discardBlocked = isReviewing || file.status === "renamed";
    const discard = document.createElement("button");
    discard.type = "button";
    discard.className = "secondary btn-icon";
    discard.title = file.status === "renamed" ? "Can't discard a rename here - ask for git help" : "Discard changes to this file";
    discard.disabled = discardBlocked;
    discard.appendChild(makeIcon("trash"));
    discard.addEventListener("click", (e) => {
      e.stopPropagation();
      discardReviewChangesFile(file.path);
    });
    row.appendChild(discard);

    row.addEventListener("click", () => selectReviewChangesFile(file.path));
    reviewChangesList.appendChild(row);
  }
};

const selectReviewChangesFile = async (path) => {
  reviewChangesSelected = path;
  renderReviewChangesList();
  reviewChangesDiff.textContent = "Loading...";
  try {
    reviewChangesDiff.textContent = await invoke("git_diff_for_file", { path });
  } catch (err) {
    reviewChangesDiff.textContent = "ERROR: " + err;
  }
};

const refreshReviewChanges = async () => {
  reviewChangesFiles = await invoke("git_changed_files");
  if (!reviewChangesFiles.some((f) => f.path === reviewChangesSelected)) {
    reviewChangesSelected = null;
    reviewChangesDiff.textContent = "Select a file to see its changes.";
  }
  renderReviewChangesList();
  setPublishButtonsEmphasis(reviewChangesFiles.length > 0);
};

// pws-4g2n's soft, in-app half - a reminder, not a block (nothing local-only
// can actually stop a direct git push, see github_enable_branch_protection
// for the real enforcement). Only fires when BOTH are true: the site has
// declared it has more than one editor (Settings → This site), and this is
// actually the live branch right now - a solo editor, or anyone on a
// draft, never sees this.
// A real 3-way choice ("make sure you meant to," not a funnel toward
// drafting only) - "cancel"/"draft"/"anyway", not a plain boolean, since
// Sean's own revision explicitly rejected blocking a deliberate call to
// save straight to the live site.
const liveSaveWarningPanel = document.getElementById("live-save-warning-panel");
const liveSaveWarningTitle = document.getElementById("live-save-warning-title");
let liveSaveWarningResolve = null;

const askLiveSaveWarning = (actionLabel) =>
  new Promise((resolve) => {
    liveSaveWarningTitle.textContent = `${actionLabel} directly to the live site?`;
    liveSaveWarningResolve = resolve;
    liveSaveWarningPanel.style.display = "flex";
  });

const closeLiveSaveWarning = (outcome) => {
  liveSaveWarningPanel.style.display = "none";
  if (liveSaveWarningResolve) liveSaveWarningResolve(outcome);
  liveSaveWarningResolve = null;
};

document.getElementById("live-save-warning-cancel").addEventListener("click", () => closeLiveSaveWarning("cancel"));
document.getElementById("live-save-warning-draft").addEventListener("click", () => closeLiveSaveWarning("draft"));
document.getElementById("live-save-warning-anyway").addEventListener("click", () => closeLiveSaveWarning("anyway"));
wirePanelKeys(liveSaveWarningPanel, "live-save-warning-anyway", "live-save-warning-cancel");

// Returns "anyway" (proceed, same as if this check didn't exist), "draft"
// (go start one instead, abort the original action), or "cancel" (abort,
// do nothing) - only ever asks when BOTH on the live branch right now AND
// the site's been flagged (manually or auto-detected via list_all_authors,
// pws-4g2n) as having more than one editor.
const confirmIfSavingDirectlyToLive = async (actionLabel) => {
  if (!isOnLiveBranch) return "anyway";
  let multipleEditors = false;
  try {
    const [collab, authors] = await Promise.all([invoke("get_git_collab_config"), invoke("list_all_authors")]);
    multipleEditors = collab.multipleEditors || authors.length > 1;
  } catch {
    return "anyway"; // Best-effort - never block the real action over this check failing.
  }
  if (!multipleEditors) return "anyway";
  return askLiveSaveWarning(actionLabel);
};

document.getElementById("review-changes-commit").addEventListener("click", async () => {
  const message = reviewChangesCommitMsg.value.trim();
  if (!message) {
    reviewChangesStatus.textContent = "Describe what changed first.";
    return;
  }
  const liveSaveOutcome = await confirmIfSavingDirectlyToLive("Checkpoint");
  if (liveSaveOutcome === "cancel") return;
  if (liveSaveOutcome === "draft") {
    showAppMainPage("drafts");
    return;
  }
  reviewChangesStatus.textContent = "Checkpointing...";
  try {
    await invoke("git_commit", { message, author: currentAuthorName });
    reviewChangesCommitMsg.value = "";
    reviewChangesStatus.textContent = "Checkpointed.";
    await refreshReviewChanges();
  } catch (err) {
    reviewChangesStatus.textContent = "";
    showError(err);
  }
});

// Disabled for the duration of their own operation - a correctness fix,
// not just polish (prevents a double-submit mid-push/mid-pull), per
// design's pws-662d.2 note. Both end by refreshing the persistent PR-state
// display regardless of how they finished, rather than leaving behind a
// stale one-time message.
document.getElementById("review-changes-pull").addEventListener("click", async () => {
  reviewChangesPullButton.disabled = true;
  reviewChangesPushButton.disabled = true;
  reviewSyncStatus.classList.remove("status-success", "status-error");
  reviewSyncStatus.textContent = "Getting the latest changes...";
  try {
    await invoke("git_pull");
    await refreshReviewChanges();
    await refreshFileList();
    // Picks up anything the pull changed in the file currently open -
    // reload's own click handler is a no-op with nothing open.
    document.getElementById("reload").click();
  } catch (err) {
    showError(describeGitError(err));
  }
  await refreshDraftPrState();
  reviewChangesPullButton.disabled = false;
  reviewChangesPushButton.disabled = false;
});

document.getElementById("review-changes-push").addEventListener("click", async () => {
  const liveSaveOutcome = await confirmIfSavingDirectlyToLive("Send changes");
  if (liveSaveOutcome === "cancel") return;
  if (liveSaveOutcome === "draft") {
    showAppMainPage("drafts");
    return;
  }
  reviewChangesPullButton.disabled = true;
  reviewChangesPushButton.disabled = true;
  reviewSyncStatus.classList.remove("status-success", "status-error");
  reviewSyncStatus.textContent = "Sending changes...";
  try {
    await invoke("git_push");
    reviewSyncStatus.textContent = "Sent. Opening a pull request for review...";
    try {
      const branch = await invoke("current_branch");
      await invoke("github_create_pull_request", { title: branch, body: "" });
    } catch (prErr) {
      // The branch itself sent fine - a PR is a separate, best-effort step
      // on top of that, most commonly missing because no personal access
      // token is configured yet (see github_create_pull_request's own
      // errors) - so this doesn't get treated as the push itself failing.
      showError("Sent, but couldn't open a pull request: " + prErr);
    }
  } catch (err) {
    showError(describeGitError(err));
  }
  await refreshDraftPrState();
  reviewChangesPullButton.disabled = false;
  reviewChangesPushButton.disabled = false;
});

// Someone switched branches from outside the app (a terminal `git
// checkout`, most likely) - every open tab's content may now belong to a
// different branch entirely, so those get closed without an attempted
// save (saving now would write the OLD branch's buffer onto the NEW
// branch's files) rather than just flagged, unlike a single file's
// external-edit banner.
const { listen } = window.__TAURI__.event;

listen("branch-changed", async () => {
  try {
    closeAllTabsQuietly();
    await refreshFileList();
    if (fileSelect.value) await openTab(fileSelect.value);
    await refreshLocalDrafts();
    refreshDraftFeedback();
    refreshDraftPrState();
    bannerMessage.textContent = "The checked-out branch changed outside the app - reloaded.";
    banner.style.display = "block";
  } catch (err) {
    console.error("couldn't refresh after an external branch change:", err);
  }
});

// Startup drift check, per pws-y8t's design - a network call (fetch
// against origin) when a remote's configured, so this runs in the
// background rather than blocking the rest of startup on it.
refreshLocalDrafts();
