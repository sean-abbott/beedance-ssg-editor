// Site menu editor: view/add/remove/reorder the site's main navigation,
// backed by config.toml's [[extra.menu]] (get_site_menu/set_site_menu in
// menu.rs) - the same {name, url, parent} shape the bundled sample site's
// Abridge theme already reads natively, so this same editor works whether
// or not the site's actual theme happens to be Abridge.
//
// One level of nesting: a row can be "nested under" any top-level row via
// its Parent dropdown, which renders as a dropdown/submenu in a theme whose
// template reads `parent` (see the README's theme-setup notes). Rows are
// always kept in "grouped" order - a nested row sits directly after the
// top-level row it's nested under - both for display and for what
// set_site_menu saves (menu.rs's own writer also re-groups defensively, but
// this module maintains the invariant itself too so up/down/drag have a
// simple contiguous block to work with). A child cannot itself be chosen as
// another row's parent - only one level deep.

import {
  wirePanelKeys,
  showError,
  nowForZola,
  currentAuthorName,
  refreshFileList,
  createSearchCombobox,
  reviewModeActive,
} from "./editor-core.js";
import { makeIcon } from "./icons.js";

const { invoke } = window.__TAURI__.core;

const siteMenuList = document.getElementById("site-menu-list");
const siteMenuStatus = document.getElementById("site-menu-status");

const createPanel = document.getElementById("site-menu-create-panel");
const createTitleEl = document.getElementById("site-menu-create-title");
const createInput = document.getElementById("site-menu-create-input");
const createSectionRow = document.getElementById("site-menu-create-section-row");
const createSectionSelect = document.getElementById("site-menu-create-section");
const createStatus = document.getElementById("site-menu-create-status");

// {name, kind: "page"|"external", pageUrl, externalUrl} per row - pageUrl/
// externalUrl are kept side by side rather than a single "value" so
// switching the kind dropdown back and forth never loses whatever was
// already chosen/typed in the other one. "New page.../New section..." are
// transient kindSelect choices, not a durable row.kind - picking one opens
// createPanel instead (see openCreatePanel), and the row itself only ever
// settles back into "page" (on success) or whatever it already was (on
// cancel).
let rows = [];
// {path, label, title, group, isSectionIndex} for every content file (not
// templates) - populates each row's "existing page" picker. label is the
// disambiguated "Title (Group)" shown there; title is the page's own plain
// title, used as the menu entry's name when left blank (see saveSiteMenu);
// group/isSectionIndex drive the picker's grouped view and its "Section"
// tag (see createSearchCombobox in editor-core.js).
let linkablePages = [];
// {slug, title} for every top-level section - populates the create-page
// popup's own parent-section dropdown (same source create_page's own
// standalone dialog uses).
let sections = [];
// Which row/kind createPanel is currently working on.
let pendingCreate = null;

const zolaUrlForPage = (path) => "@/" + path.replace(/^content\//, "");

// Re-fetched (rather than hand-synthesized) after creating a page/section,
// so a freshly created entry's label/group matches exactly what a real
// panel-open would show - no risk of this JS drifting from site.rs's own
// group/label logic.
const refreshPagesAndSections = async () => {
  const [files, sectionList] = await Promise.all([invoke("list_editable_files_detailed"), invoke("list_page_sections")]);
  linkablePages = files
    .filter((f) => f.group !== "Templates")
    .map((f) => ({
      path: f.path,
      label: `${f.label} (${f.group})`,
      title: f.label,
      group: f.group,
      isSectionIndex: f.isSectionIndex,
    }));
  sections = sectionList;
};

const openCreatePanel = (row, kind) => {
  pendingCreate = { row, kind };
  createTitleEl.textContent = kind === "new-page" ? "New page" : "New section";
  createInput.value = "";
  createStatus.textContent = "";
  createSectionRow.style.display = kind === "new-page" ? "block" : "none";
  if (kind === "new-page") {
    createSectionSelect.innerHTML = "";
    for (const s of sections) {
      const opt = document.createElement("option");
      opt.value = s.slug;
      opt.textContent = s.title;
      createSectionSelect.appendChild(opt);
    }
    if (sections.length === 0) {
      createStatus.textContent = "This site has no existing sections to add a page to yet.";
    }
  }
  createPanel.style.display = "flex";
  createInput.focus();
};

// Indices of every top-level (unnested) row, in their current display order.
const topLevelIndices = () => rows.map((_, idx) => idx).filter((idx) => !rows[idx].parent);

// Exclusive end index of the contiguous block starting at a top-level row's
// index - itself plus every row immediately following it that's nested
// under it (children are always kept contiguous right after their parent,
// see the module doc comment).
const groupEnd = (topIdx) => {
  let j = topIdx + 1;
  while (j < rows.length && rows[j].parent) j++;
  return j;
};

// Swaps two adjacent blocks of `rows` in place: [startA, endA) and
// [endA, endB) trade places. Used to move a whole top-level group (itself
// plus its children) past an adjacent one in a single step, regardless of
// how many children either side has.
const swapAdjacentBlocks = (startA, endA, endB) => {
  const blockA = rows.slice(startA, endA);
  const blockB = rows.slice(endA, endB);
  rows.splice(startA, endB - startA, ...blockB, ...blockA);
};

// A real 3-way choice (cancel / keep children, un-nested / remove them too)
// for deleting a top-level entry that has its own nested children -
// mirrors git-workflow.js's live-save warning panel, which has the same
// "ask, don't just cascade or just block" shape.
const menuDeleteParentPanel = document.getElementById("menu-delete-parent-panel");
const menuDeleteParentMessage = document.getElementById("menu-delete-parent-message");
let menuDeleteParentResolve = null;

const askMenuDeleteParentChoice = (name, childCount) =>
  new Promise((resolve) => {
    menuDeleteParentMessage.textContent =
      `"${name}" has ${childCount} link${childCount === 1 ? "" : "s"} nested under it. ` +
      `Remove those too, or keep them as top-level links?`;
    menuDeleteParentResolve = resolve;
    menuDeleteParentPanel.style.display = "flex";
  });

const closeMenuDeleteParentChoice = (outcome) => {
  menuDeleteParentPanel.style.display = "none";
  if (menuDeleteParentResolve) menuDeleteParentResolve(outcome);
  menuDeleteParentResolve = null;
};

document.getElementById("menu-delete-parent-cancel").addEventListener("click", () => closeMenuDeleteParentChoice("cancel"));
document.getElementById("menu-delete-parent-keep").addEventListener("click", () => closeMenuDeleteParentChoice("keep"));
document.getElementById("menu-delete-parent-remove-all").addEventListener("click", () => closeMenuDeleteParentChoice("remove-all"));
wirePanelKeys(menuDeleteParentPanel, "menu-delete-parent-remove-all", "menu-delete-parent-cancel");

// Reassigns `row`'s nesting (null/"" = top level, otherwise the name of an
// existing top-level row) and moves it to sit directly after that parent's
// last existing child (or right after the parent itself if it has none
// yet) - keeping the contiguous-block invariant intact. If `row` currently
// has its own children, they're promoted to top-level first: one level of
// nesting only, so a row that's itself being nested under something else
// can't keep grandchildren.
const onParentChange = (row, newParentName) => {
  if (!row.parent) {
    for (const r of rows) {
      if (r.parent === row.name) r.parent = null;
    }
  }
  rows.splice(rows.indexOf(row), 1);
  row.parent = newParentName || null;
  if (row.parent) {
    const parentIdx = rows.findIndex((r) => !r.parent && r.name === row.parent);
    let insertAt = parentIdx + 1;
    while (insertAt < rows.length && rows[insertAt].parent === row.parent) insertAt++;
    rows.splice(insertAt, 0, row);
  } else {
    rows.push(row);
  }
  renderSiteMenuList();
};

const renderSiteMenuList = () => {
  siteMenuList.innerHTML = "";
  const isReviewing = reviewModeActive != null;
  document.getElementById("site-menu-add").disabled = isReviewing;
  document.getElementById("site-menu-save").disabled = isReviewing;
  rows.forEach((row, i) => {
    const el = document.createElement("div");
    el.className = row.parent ? "menu-entry-row is-child" : "menu-entry-row";

    // Drag to reorder - the up/down buttons below work fine for a small
    // nudge, but repeatedly clicking "up" at a fixed mouse position to move
    // something a long way doesn't keep hitting the same row (each click
    // reshuffles which row's button ends up under the cursor next). A drag
    // sidesteps that entirely: the dragged block's own elements visually
    // track the pointer for the whole gesture (a CSS transform, not a
    // rebuild - rebuilding mid-drag would drop the pointer capture this
    // relies on), and the array only actually reorders once, on release.
    //
    // Only top-level rows are draggable, and a whole group (the row plus
    // every child nested under it) moves together - a nested row reorders
    // via its up/down buttons instead, bounded to its own siblings. Target
    // detection uses the OTHER top-level rows' real on-screen position
    // (not a fixed row-height assumption), since groups vary in size once
    // some have children and others don't.
    const dragHandle = document.createElement("span");
    dragHandle.className = "menu-entry-drag";
    dragHandle.title = row.parent ? "" : "Drag to reorder";
    // An SVG grip icon rather than a Unicode glyph (the earlier "⠿" was
    // hard to see - too small/faint, and glyph rendering/legibility varies
    // across this app's 3 target webviews anyway) - vector paths render
    // identically everywhere, unlike font glyph coverage/hinting.
    dragHandle.appendChild(makeIcon("grip"));
    if (isReviewing || row.parent) dragHandle.style.cursor = "default";
    dragHandle.addEventListener("pointerdown", (e) => {
      if (isReviewing || row.parent) return;
      e.preventDefault();
      const groupStart = i;
      const groupLen = groupEnd(i) - i;
      const draggedRows = rows.slice(groupStart, groupStart + groupLen);
      const startY = e.clientY;
      // A fixed snapshot, taken before the indicator (below) becomes a
      // sibling and shifts live DOM positions around - rowEls stays index-
      // aligned with `rows` as it stood at the start of the drag.
      const rowEls = Array.from(siteMenuList.children);
      const groupEls = rowEls.slice(groupStart, groupStart + groupLen);
      dragHandle.setPointerCapture(e.pointerId);
      groupEls.forEach((ge) => ge.classList.add("dragging"));

      // Every OTHER top-level row's object + element - what the dragged
      // block can land before. Fixed for the whole gesture: these rows
      // don't move (only the dragged block's elements get a CSS transform),
      // so their rects stay valid reference points throughout.
      const otherTops = rows
        .map((r, idx) => ({ r, idx }))
        .filter(({ r, idx }) => !r.parent && (idx < groupStart || idx >= groupStart + groupLen));
      const otherTopEls = otherTops.map(({ idx }) => rowEls[idx]);

      const indicator = document.createElement("div");
      indicator.className = "menu-entry-drop-indicator";

      // Which existing top-level row (or null, meaning "the very end") the
      // dragged block should land directly before, based on where its
      // pointer currently is relative to each candidate's own vertical
      // midpoint.
      const computeTargetBefore = (clientY) => {
        for (let k = 0; k < otherTops.length; k++) {
          const rect = otherTopEls[k].getBoundingClientRect();
          if (clientY < rect.top + rect.height / 2) return otherTops[k].r;
        }
        return null;
      };
      const placeIndicator = (targetBefore) => {
        const beforeEl = targetBefore ? rowEls[rows.indexOf(targetBefore)] : null;
        siteMenuList.insertBefore(indicator, beforeEl);
      };
      let currentTarget = computeTargetBefore(startY);
      placeIndicator(currentTarget);

      const onMove = (moveEvent) => {
        groupEls.forEach((ge) => (ge.style.transform = `translateY(${moveEvent.clientY - startY}px)`));
        currentTarget = computeTargetBefore(moveEvent.clientY);
        placeIndicator(currentTarget);
      };
      const onUp = () => {
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onUp);
        groupEls.forEach((ge) => {
          ge.classList.remove("dragging");
          ge.style.transform = "";
        });
        indicator.remove();

        rows.splice(groupStart, groupLen);
        const insertAt = currentTarget ? rows.indexOf(currentTarget) : rows.length;
        rows.splice(insertAt, 0, ...draggedRows);
        renderSiteMenuList();
      };
      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onUp);
    });

    const up = document.createElement("button");
    up.type = "button";
    up.className = "secondary";
    up.textContent = "▲";
    up.title = "Move up";
    up.disabled =
      isReviewing || (row.parent ? i === 0 || rows[i - 1].parent !== row.parent : topLevelIndices().indexOf(i) === 0);
    up.addEventListener("click", () => {
      if (!row.parent) {
        const tops = topLevelIndices();
        const p = tops.indexOf(i);
        if (p > 0) swapAdjacentBlocks(tops[p - 1], i, groupEnd(i));
      } else if (i > 0 && rows[i - 1].parent === row.parent) {
        [rows[i - 1], rows[i]] = [rows[i], rows[i - 1]];
      }
      renderSiteMenuList();
    });

    const down = document.createElement("button");
    down.type = "button";
    down.className = "secondary";
    down.textContent = "▼";
    down.title = "Move down";
    down.disabled =
      isReviewing ||
      (row.parent
        ? i === rows.length - 1 || rows[i + 1].parent !== row.parent
        : topLevelIndices().indexOf(i) === topLevelIndices().length - 1);
    down.addEventListener("click", () => {
      if (!row.parent) {
        const tops = topLevelIndices();
        const p = tops.indexOf(i);
        if (p < tops.length - 1) swapAdjacentBlocks(i, tops[p + 1], groupEnd(tops[p + 1]));
      } else if (i < rows.length - 1 && rows[i + 1].parent === row.parent) {
        [rows[i + 1], rows[i]] = [rows[i], rows[i + 1]];
      }
      renderSiteMenuList();
    });

    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.className = "menu-entry-name";
    nameInput.placeholder = "Label";
    nameInput.value = row.name;
    nameInput.disabled = isReviewing;
    nameInput.addEventListener("input", () => {
      // A top-level entry's name is what its children's `parent` field
      // points at - keep those pointed at it live as it's retyped, rather
      // than silently detaching every child from a renamed parent.
      const oldName = row.name;
      const newName = nameInput.value;
      if (!row.parent && oldName !== newName) {
        for (const r of rows) {
          if (r !== row && r.parent === oldName) r.parent = newName;
        }
      }
      row.name = newName;
    });
    nameInput.addEventListener("blur", () => {
      // The Parent dropdown on any child row shows its parent's name as
      // plain option text, which a mid-edit rename (above) doesn't retouch
      // live - re-render once editing settles so no dropdown is left
      // showing a stale label.
      if (!row.parent && rows.some((r) => r.parent === row.name)) renderSiteMenuList();
    });

    const parentSelect = document.createElement("select");
    parentSelect.className = "menu-entry-parent";
    parentSelect.title = "Nest under";
    parentSelect.disabled = isReviewing;
    const topOpt = document.createElement("option");
    topOpt.value = "";
    topOpt.textContent = "Top level";
    parentSelect.appendChild(topOpt);
    for (const candidate of rows) {
      if (candidate === row || candidate.parent) continue;
      const opt = document.createElement("option");
      opt.value = candidate.name;
      opt.textContent = candidate.name || "(untitled)";
      parentSelect.appendChild(opt);
    }
    parentSelect.value = row.parent || "";
    parentSelect.addEventListener("change", () => onParentChange(row, parentSelect.value));

    const kindSelect = document.createElement("select");
    kindSelect.className = "menu-entry-kind";
    for (const [value, text] of [
      ["page", "Existing page"],
      ["new-page", "New page…"],
      ["new-section", "New section…"],
      ["external", "Web address"],
    ]) {
      const opt = document.createElement("option");
      opt.value = value;
      opt.textContent = text;
      kindSelect.appendChild(opt);
    }
    kindSelect.value = row.kind;
    kindSelect.disabled = isReviewing;

    // Same searchable combobox the main "Open file" control uses (see
    // createSearchCombobox in editor-core.js) - a plain <select> here had
    // no search at all, and made it easy to lose track of a page that was
    // created but never added to the nav (Sean: "I can find environment
    // now" once he tried the top-level picker instead). Each entry's
    // isSectionIndex also gets a "Section" tag, since it's otherwise not
    // obvious which pages could have something nested under them.
    const pageWrap = document.createElement("span");
    pageWrap.className = "menu-entry-page-wrap";
    const pageInput = document.createElement("input");
    pageInput.type = "text";
    pageInput.className = "menu-entry-page";
    pageInput.placeholder = "Search pages…";
    pageInput.disabled = isReviewing;
    const pageResults = document.createElement("div");
    pageResults.className = "search-combobox-results";
    pageWrap.append(pageInput, pageResults);

    const pageCombobox = createSearchCombobox({
      input: pageInput,
      resultsEl: pageResults,
      getEntries: () => linkablePages,
      getCurrentLabel: () => linkablePages.find((p) => zolaUrlForPage(p.path) === row.pageUrl)?.label || "",
      onSelect: (entry) => {
        row.pageUrl = zolaUrlForPage(entry.path);
        row.justCreated = false;
        newBadge.style.display = "none";
      },
    });
    pageCombobox.syncDisplay();

    // Marks a row whose page/section was just minted through this same
    // dialog (openCreatePanel) rather than picked from what already
    // existed - it otherwise looks identical to any other "Existing page"
    // entry, with nothing showing it's actually brand new. Visibility is
    // set below, by applyKindVisibility.
    const newBadge = document.createElement("span");
    newBadge.className = "menu-entry-new-badge";
    newBadge.textContent = "New";

    const urlInput = document.createElement("input");
    urlInput.type = "text";
    urlInput.className = "menu-entry-url";
    urlInput.placeholder = "https://...";
    urlInput.value = row.externalUrl;
    urlInput.disabled = isReviewing;
    urlInput.addEventListener("input", () => {
      row.externalUrl = urlInput.value;
    });

    const applyKindVisibility = () => {
      pageWrap.style.display = row.kind === "page" ? "" : "none";
      urlInput.style.display = row.kind === "external" ? "" : "none";
      newBadge.style.display = row.kind === "page" && row.justCreated ? "" : "none";
      nameInput.placeholder = row.kind === "page" ? "Label (defaults to the page's title)" : "Label";
    };
    applyKindVisibility();
    kindSelect.addEventListener("change", () => {
      const chosen = kindSelect.value;
      if (chosen === "new-page" || chosen === "new-section") {
        // Doesn't change row.kind (or the row's layout) at all yet - only a
        // successful create in the popup does that (see
        // site-menu-create-confirm). Snap the dropdown back to what the
        // row actually still is right away, rather than leaving it showing
        // a transient choice the row hasn't adopted.
        kindSelect.value = row.kind;
        openCreatePanel(row, chosen);
        return;
      }
      row.kind = chosen;
      applyKindVisibility();
    });

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "secondary btn-icon";
    remove.appendChild(makeIcon("trash"));
    remove.title = "Remove this link";
    remove.disabled = isReviewing;
    remove.addEventListener("click", async () => {
      const children = row.parent ? [] : rows.filter((r) => r.parent === row.name);
      if (children.length > 0) {
        const outcome = await askMenuDeleteParentChoice(row.name, children.length);
        if (outcome === "cancel") return;
        if (outcome === "remove-all") {
          rows = rows.filter((r) => r !== row && !children.includes(r));
        } else {
          for (const child of children) child.parent = null;
          rows = rows.filter((r) => r !== row);
        }
      } else {
        rows.splice(rows.indexOf(row), 1);
      }
      renderSiteMenuList();
    });

    el.append(dragHandle, up, down, nameInput, kindSelect, pageWrap, newBadge, urlInput, parentSelect, remove);
    siteMenuList.appendChild(el);
  });
};

// Reloaded every time the Menu page is navigated to - its own sidebar
// destination (moved out of Pages per pws-auax, per real-user feedback that
// it was "buried in the pages pane") - a full page, not a modal you
// explicitly "open", so there's no single entry point left to hang the data
// load on.
let siteMenuLoaded = false;

const loadSiteMenu = async () => {
  setSiteMenuStatus("", null);
  try {
    const entries = await invoke("get_site_menu");
    await refreshPagesAndSections();

    rows = entries.map((e) => {
      const isExternal = /^https?:\/\//.test(e.url);
      return {
        name: e.name,
        kind: isExternal ? "external" : "page",
        pageUrl: isExternal ? (linkablePages[0] ? zolaUrlForPage(linkablePages[0].path) : "") : e.url,
        externalUrl: isExternal ? e.url : "",
        parent: e.parent || null,
      };
    });
    renderSiteMenuList();
    siteMenuLoaded = true;
  } catch (err) {
    showError(err);
  }
};

document.addEventListener("beedance:page-changed", (e) => {
  if (e.detail.page === "menu" && !siteMenuLoaded) loadSiteMenu();
});
// A site switch (the sidebar's site selector) never fires page-changed, so
// without this the list kept showing the PREVIOUS site's menu if this page
// had already been visited once this session - same missing-trigger bug
// fixed the same way in settings.js and git-workflow.js.
document.addEventListener("beedance:site-changed", () => {
  siteMenuLoaded = false;
  loadSiteMenu();
});
// Review mode can toggle while the Menu page happens to already be open -
// re-render so every row's controls pick up the disabled state right away.
document.addEventListener("beedance:tab-changed", () => {
  if (siteMenuLoaded && document.getElementById("menu-page").style.display !== "none") renderSiteMenuList();
});

document.getElementById("site-menu-add").addEventListener("click", () => {
  rows.push({
    name: "",
    kind: "page",
    pageUrl: linkablePages[0] ? zolaUrlForPage(linkablePages[0].path) : "",
    externalUrl: "",
    parent: null,
  });
  renderSiteMenuList();
});

document.getElementById("site-menu-create-cancel").addEventListener("click", () => {
  createPanel.style.display = "none";
  pendingCreate = null;
});

document.getElementById("site-menu-create-confirm").addEventListener("click", async () => {
  if (!pendingCreate) return;
  const { row, kind } = pendingCreate;
  const title = createInput.value.trim();
  if (!title) {
    createStatus.textContent = "Enter a title first.";
    return;
  }
  if (kind === "new-page" && !createSectionSelect.value) {
    createStatus.textContent = "Choose a section first.";
    return;
  }
  createStatus.textContent = "Creating...";
  try {
    const path =
      kind === "new-page"
        ? await invoke("create_page", {
            title,
            section: createSectionSelect.value,
            datetime: nowForZola(),
            author: currentAuthorName,
          })
        : await invoke("create_section", { title, author: currentAuthorName });
    // Both the menu editor's own page/section pickers AND the main "Open
    // file" dropdown need to know about this - they're two separate
    // frontend modules with their own independently-fetched copies of the
    // same underlying file list, so creating a file through this dialog
    // doesn't otherwise reach the other one at all.
    await Promise.all([refreshPagesAndSections(), refreshFileList()]);
    row.kind = "page";
    row.pageUrl = zolaUrlForPage(path);
    row.justCreated = true;
    if (!row.name.trim()) row.name = title;
    createPanel.style.display = "none";
    pendingCreate = null;
    renderSiteMenuList();
  } catch (err) {
    createStatus.textContent = "";
    showError(err);
  }
});

let siteMenuStatusClearTimer = null;

const setSiteMenuStatus = (text, kind) => {
  clearTimeout(siteMenuStatusClearTimer);
  siteMenuStatus.textContent = text;
  siteMenuStatus.classList.remove("status-success", "status-error");
  if (kind) siteMenuStatus.classList.add(kind === "success" ? "status-success" : "status-error");
  if (kind === "success") {
    siteMenuStatusClearTimer = setTimeout(() => {
      siteMenuStatus.textContent = "";
      siteMenuStatus.classList.remove("status-success");
    }, 3000);
  }
};

// Returns true on a successful save, false on a validation problem or a
// real error (already reported, either inline or via showError) - so
// site-menu-save-close only closes the panel once the save actually went
// through, not just because the button was clicked.
const saveSiteMenu = async () => {
  const entries = [];
  for (const row of rows) {
    const url = row.kind === "external" ? row.externalUrl.trim() : row.pageUrl;
    // Leaving the label blank for an existing-page entry defaults it to
    // that page's own title - no need to pick a page from the dropdown
    // and then retype its exact title right back into the label field.
    // A web address has no title to fall back on, so it still needs one.
    let name = row.name.trim();
    if (!name && row.kind === "page") {
      name = linkablePages.find((p) => zolaUrlForPage(p.path) === url)?.title || "";
    }
    if (!name || !url) {
      setSiteMenuStatus("Every link needs a label and a destination.", "error");
      return false;
    }
    entries.push({ name, url, parent: row.parent || null });
  }
  setSiteMenuStatus("Saving...", null);
  try {
    await invoke("set_site_menu", { entries });
    setSiteMenuStatus("✓ Saved.", "success");
    return true;
  } catch (err) {
    setSiteMenuStatus("", null);
    showError(err);
    return false;
  }
};

document.getElementById("site-menu-save").addEventListener("click", saveSiteMenu);

wirePanelKeys(createPanel, "site-menu-create-confirm", "site-menu-create-cancel");
