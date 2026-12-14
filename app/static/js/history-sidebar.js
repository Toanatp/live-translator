/**
 * HistorySidebarController: ChatGPT-style sidebar navigation, Mode Switcher,
 * Bottom Controls Popover, Pinned/Recent SQLite history, and Context Menu.
 */

const PIN_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>';
const DOTS_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>';
const CHAT_BUBBLE_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/></svg>';
const NEW_CHAT_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z"/></svg>';

function foldSearchText(str) {
  return (str || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d");
}

function appendHighlighted(parentEl, text, query) {
  const raw = text || "";
  const q = foldSearchText(query).trim();
  if (!q) {
    parentEl.textContent = raw;
    return;
  }
  const foldedRaw = foldSearchText(raw);
  const idx = foldedRaw.indexOf(q);
  if (idx < 0) {
    parentEl.textContent = raw;
    return;
  }
  // Map folded character positions cleanly back to original string indices.
  const start = idx;
  const end = Math.min(raw.length, idx + q.length);
  parentEl.append(
    document.createTextNode(raw.slice(0, start)),
    Object.assign(document.createElement("mark"), { textContent: raw.slice(start, end) }),
    document.createTextNode(raw.slice(end))
  );
}

function formatRelativeDate(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
  return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}`;
}

const SIDEBAR_COLLAPSED_KEY = "live-translator.sidebar.collapsed";
const DEFAULT_TITLE = "Hội thoại mới";

export class HistorySidebarController {
  constructor(callbacks = {}) {
    this.onModeChange = callbacks.onModeChange || (() => {});
    this.onNewConversation = callbacks.onNewConversation || (() => {});
    this.onLoadConversation = callbacks.onLoadConversation || (() => {});
    this.getSessionMeta = callbacks.getSessionMeta || (() => ({
      mode: "conversation",
      sourceLang: "vi",
      targetLang: "en",
    }));

    this.conversations = [];
    this.activeConvId = null;
    this.activeConvTitle = DEFAULT_TITLE;
    this._creatingPromise = null;
    this._contextTarget = null;
    this._renameTargetId = null;
    this._deleteTargetId = null;
    this._searchTimer = null;
    this._searchResults = [];
    this._searchFocusIdx = -1;

    this._grabDom();
    this._initSidebarState();
    this._bindEvents();
  }

  _grabDom() {
    this.appShell = document.getElementById("appShell");
    this.backdrop = document.getElementById("sidebarBackdrop");
    this.collapseBtn = document.getElementById("sidebarCollapseBtn");
    this.railExpandBtn = document.getElementById("railExpandBtn");
    this.railSearchBtn = document.getElementById("railSearchBtn");
    this.railModeBtn = document.getElementById("railModeBtn");
    this.openBtn = document.getElementById("sidebarOpenBtn");

    this.modeBtn = document.getElementById("modeSwitcherBtn");
    this.modeLabel = document.getElementById("modeSwitcherLabel");
    this.modeMenu = document.getElementById("modeSwitcherMenu");

    this.searchToggle = document.getElementById("sidebarSearchToggle");
    this.searchOverlay = document.getElementById("searchOverlay");
    this.searchModalInput = document.getElementById("searchModalInput");
    this.closeSearchModal = document.getElementById("closeSearchModal");
    this.searchSectionTitle = document.getElementById("searchSectionTitle");
    this.searchResultsList = document.getElementById("searchResultsList");
    this.searchEmptyState = document.getElementById("searchEmptyState");

    this.newBtn = document.getElementById("newConversationBtn");
    this.pinnedSection = document.getElementById("pinnedSection");
    this.pinnedList = document.getElementById("pinnedList");
    this.recentList = document.getElementById("recentList");
    this.emptyNote = document.getElementById("historyEmptyNote");

    this.footerBtn = document.getElementById("sidebarMenuBtn");
    this.footerPopover = document.getElementById("sidebarMenuPopover");

    this.titleBtn = document.getElementById("activeConvTitleBtn");
    this.titleEl = document.getElementById("activeConvTitle");

    this.ctxMenu = document.getElementById("convContextMenu");
    this.ctxPinBtn = document.getElementById("ctxPinBtn");
    this.ctxPinLabel = document.getElementById("ctxPinLabel");
    this.ctxRenameBtn = document.getElementById("ctxRenameBtn");
    this.ctxExportBtn = document.getElementById("ctxExportBtn");
    this.ctxDeleteBtn = document.getElementById("ctxDeleteBtn");

    this.renameOverlay = document.getElementById("renameOverlay");
    this.renameForm = document.getElementById("renameForm");
    this.renameInput = document.getElementById("renameInput");
    this.closeRename = document.getElementById("closeRename");
    this.cancelRename = document.getElementById("cancelRename");

    this.deleteOverlay = document.getElementById("deleteConfirmOverlay");
    this.deleteTargetName = document.getElementById("deleteTargetName");
    this.closeDelete = document.getElementById("closeDeleteConfirm");
    this.cancelDelete = document.getElementById("cancelDeleteConfirm");
    this.confirmDeleteBtn = document.getElementById("confirmDeleteBtn");
  }

  _initSidebarState() {
    if (!this.appShell) return;
    if (localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "true") {
      this.appShell.classList.add("sidebar-collapsed");
    }
  }

  _isMobile() {
    return window.innerWidth <= 840;
  }

  _closeMobileDrawer() {
    if (this.appShell) this.appShell.classList.remove("sidebar-mobile-open");
  }

  closeAllPopovers() {
    if (this.modeMenu) this.modeMenu.classList.add("hidden");
    if (this.modeBtn) this.modeBtn.setAttribute("aria-expanded", "false");
    if (this.footerPopover) this.footerPopover.classList.add("hidden");
    if (this.footerBtn) this.footerBtn.setAttribute("aria-expanded", "false");
    this._closeContextMenu();
  }

  _closeContextMenu() {
    if (this.ctxMenu) this.ctxMenu.classList.add("hidden");
    document.querySelectorAll(".history-item.menu-open").forEach((el) => el.classList.remove("menu-open"));
    this._contextTarget = null;
  }

  toggleSidebar() {
    if (!this.appShell) return;
    if (this._isMobile()) {
      this.appShell.classList.toggle("sidebar-mobile-open");
      return;
    }
    const nextCollapsed = !this.appShell.classList.contains("sidebar-collapsed");
    this.appShell.classList.toggle("sidebar-collapsed", nextCollapsed);
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(nextCollapsed));
    this.closeAllPopovers();
  }

  expandSidebar() {
    if (!this.appShell) return;
    if (this._isMobile()) {
      this.appShell.classList.add("sidebar-mobile-open");
      return;
    }
    this.appShell.classList.remove("sidebar-collapsed");
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "false");
  }

  _bindEvents() {
    if (this.collapseBtn) {
      this.collapseBtn.addEventListener("click", () => {
        if (this._isMobile()) {
          this._closeMobileDrawer();
        } else {
          this.toggleSidebar();
        }
      });
    }

    if (this.railExpandBtn) {
      this.railExpandBtn.addEventListener("click", () => this.expandSidebar());
    }

    if (this.railSearchBtn) {
      this.railSearchBtn.addEventListener("click", () => this.openSearchModal());
    }

    if (this.railModeBtn) {
      this.railModeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.expandSidebar();
        if (this.modeMenu && this.modeBtn) {
          requestAnimationFrame(() => {
            this.modeMenu.classList.remove("hidden");
            this.modeBtn.setAttribute("aria-expanded", "true");
          });
        }
      });
    }

    if (this.openBtn) {
      this.openBtn.addEventListener("click", () => this.expandSidebar());
    }

    if (this.backdrop) {
      this.backdrop.addEventListener("click", () => this._closeMobileDrawer());
    }

    // Mode Switcher Dropdown
    if (this.modeBtn && this.modeMenu) {
      this.modeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const opening = this.modeMenu.classList.contains("hidden");
        this.closeAllPopovers();
        if (opening) {
          this.modeMenu.classList.remove("hidden");
          this.modeBtn.setAttribute("aria-expanded", "true");
        }
      });

      this.modeMenu.addEventListener("click", (e) => {
        const btn = e.target.closest(".mode-option");
        if (!btn) return;
        e.stopPropagation();
        const nextSimul = btn.dataset.mode === "simul";
        this.syncMode(nextSimul);
        this.closeAllPopovers();
        this.onModeChange(nextSimul);
      });
    }

    // ChatGPT-style Search Modal
    if (this.searchToggle) {
      this.searchToggle.addEventListener("click", () => this.openSearchModal());
    }
    if (this.closeSearchModal) {
      this.closeSearchModal.addEventListener("click", () => this.closeSearch());
    }
    if (this.searchOverlay) {
      this.searchOverlay.addEventListener("click", (e) => {
        if (e.target === this.searchOverlay) this.closeSearch();
      });
    }
    if (this.searchModalInput) {
      this.searchModalInput.addEventListener("input", () => {
        clearTimeout(this._searchTimer);
        this._searchTimer = setTimeout(() => {
          this._runSearch(this.searchModalInput.value.trim());
        }, 140);
      });
      this.searchModalInput.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          this._moveSearchFocus(1);
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          this._moveSearchFocus(-1);
        } else if (e.key === "Enter") {
          e.preventDefault();
          const btns = this.searchResultsList?.querySelectorAll(".search-result-item");
          if (btns && btns.length) {
            const target = btns[Math.max(0, this._searchFocusIdx)] || btns[0];
            target.click();
          }
        }
      });
    }

    // New Conversation
    if (this.newBtn) {
      this.newBtn.addEventListener("click", () => {
        this.closeAllPopovers();
        this._closeMobileDrawer();
        this.resetToNewDraft();
        this.onNewConversation();
      });
    }

    // Bottom Sidebar Footer Menu Popover
    if (this.footerBtn && this.footerPopover) {
      this.footerBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const opening = this.footerPopover.classList.contains("hidden");
        this.closeAllPopovers();
        if (opening) {
          this.footerPopover.classList.remove("hidden");
          this.footerBtn.setAttribute("aria-expanded", "true");
        }
      });

      this.footerPopover.addEventListener("click", (e) => {
        // Keep popover open when toggling inline controls (Speaker / PTT),
        // close cleanly when launching modals or external routes.
        const item = e.target.closest("#openAudio, #openGlossary, #openDual, #openOverlay, #micStatusPill");
        if (item) {
          this.closeAllPopovers();
          this._closeMobileDrawer();
        } else {
          e.stopPropagation();
        }
      });
    }

    // Active Title Click -> Rename current conversation
    if (this.titleBtn) {
      this.titleBtn.addEventListener("click", async () => {
        if (!this.activeConvId) {
          await this.ensureActiveConversation();
        }
        if (this.activeConvId) {
          this.openRenameModal(this.activeConvId, this.activeConvTitle);
        }
      });
    }

    // Context Menu Actions
    if (this.ctxPinBtn) {
      this.ctxPinBtn.addEventListener("click", () => {
        const target = this._contextTarget;
        this._closeContextMenu();
        if (target) this.togglePin(target.id, !target.pinned);
      });
    }
    if (this.ctxRenameBtn) {
      this.ctxRenameBtn.addEventListener("click", () => {
        const target = this._contextTarget;
        this._closeContextMenu();
        if (target) this.openRenameModal(target.id, target.title);
      });
    }
    if (this.ctxExportBtn) {
      this.ctxExportBtn.addEventListener("click", () => {
        const target = this._contextTarget;
        this._closeContextMenu();
        if (target) {
          window.open(`/api/conversations/${encodeURIComponent(target.id)}/export`, "_blank");
        }
      });
    }
    if (this.ctxDeleteBtn) {
      this.ctxDeleteBtn.addEventListener("click", () => {
        const target = this._contextTarget;
        this._closeContextMenu();
        if (target) this.openDeleteModal(target.id, target.title);
      });
    }

    // Rename Modal
    const closeRenameModal = () => {
      if (this.renameOverlay) this.renameOverlay.classList.add("hidden");
      this._renameTargetId = null;
    };
    if (this.closeRename) this.closeRename.addEventListener("click", closeRenameModal);
    if (this.cancelRename) this.cancelRename.addEventListener("click", closeRenameModal);
    if (this.renameOverlay) {
      this.renameOverlay.addEventListener("click", (e) => {
        if (e.target === this.renameOverlay) closeRenameModal();
      });
    }
    if (this.renameForm) {
      this.renameForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const id = this._renameTargetId;
        const nextTitle = (this.renameInput.value || "").trim();
        if (!id || !nextTitle) return;
        await this.renameConversation(id, nextTitle);
        closeRenameModal();
      });
    }

    // Delete Modal
    const closeDeleteModal = () => {
      if (this.deleteOverlay) this.deleteOverlay.classList.add("hidden");
      this._deleteTargetId = null;
    };
    if (this.closeDelete) this.closeDelete.addEventListener("click", closeDeleteModal);
    if (this.cancelDelete) this.cancelDelete.addEventListener("click", closeDeleteModal);
    if (this.deleteOverlay) {
      this.deleteOverlay.addEventListener("click", (e) => {
        if (e.target === this.deleteOverlay) closeDeleteModal();
      });
    }
    if (this.confirmDeleteBtn) {
      this.confirmDeleteBtn.addEventListener("click", async () => {
        const id = this._deleteTargetId;
        closeDeleteModal();
        if (id) await this.deleteConversation(id);
      });
    }

    // Outside click & Keyboard shortcuts
    document.addEventListener("click", () => this.closeAllPopovers());
    document.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (this.searchOverlay && !this.searchOverlay.classList.contains("hidden")) {
          this.closeSearch();
        } else {
          this.openSearchModal();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        this.toggleSidebar();
        return;
      }
      if (e.key === "Escape") {
        this.closeAllPopovers();
        this.closeSearch();
        closeRenameModal();
        closeDeleteModal();
        return;
      }
      if (this._contextTarget && !e.target.matches("input, textarea")) {
        const key = e.key.toLowerCase();
        if (key === "p") {
          e.preventDefault();
          const t = this._contextTarget;
          this._closeContextMenu();
          this.togglePin(t.id, !t.pinned);
        } else if (key === "r") {
          e.preventDefault();
          const t = this._contextTarget;
          this._closeContextMenu();
          this.openRenameModal(t.id, t.title);
        }
      }
    });
  }

  syncMode(isSimul) {
    if (this.modeLabel) {
      this.modeLabel.textContent = isSimul ? "Simul" : "Hội thoại";
    }
    if (this.modeMenu) {
      for (const btn of this.modeMenu.querySelectorAll(".mode-option")) {
        const active = (btn.dataset.mode === "simul") === Boolean(isSimul);
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-checked", String(active));
      }
    }
  }

  setActiveTitle(title) {
    this.activeConvTitle = title || DEFAULT_TITLE;
    if (this.titleEl) this.titleEl.textContent = this.activeConvTitle;
  }

  resetToNewDraft() {
    this.activeConvId = null;
    this._creatingPromise = null;
    this.setActiveTitle(DEFAULT_TITLE);
    this._renderLists();
  }

  async refreshList(query = "") {
    try {
      const url = query
        ? `/api/conversations?q=${encodeURIComponent(query)}`
        : "/api/conversations";
      const resp = await fetch(url);
      if (!resp.ok) return;
      const data = await resp.json();
      this.conversations = Array.isArray(data.conversations) ? data.conversations : [];
      this._renderLists();
    } catch (err) {
      console.warn("Failed to load conversation history:", err);
    }
  }

  _createHistoryRow(conv) {
    const row = document.createElement("div");
    row.className = "history-item" + (conv.id === this.activeConvId ? " active" : "");
    row.dataset.convId = conv.id;
    row.title = conv.title;

    const titleSpan = document.createElement("span");
    titleSpan.className = "history-item-title";
    titleSpan.textContent = conv.title;

    const actions = document.createElement("div");
    actions.className = "history-item-actions";

    const pinBtn = document.createElement("button");
    pinBtn.type = "button";
    pinBtn.className = "history-action-btn" + (conv.pinned ? " is-pinned" : "");
    pinBtn.title = conv.pinned ? "Bỏ ghim" : "Ghim";
    pinBtn.setAttribute("aria-label", pinBtn.title);
    pinBtn.innerHTML = PIN_SVG;
    pinBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.togglePin(conv.id, !conv.pinned);
    });

    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = "history-action-btn";
    moreBtn.title = "Tùy chọn";
    moreBtn.setAttribute("aria-label", "Tùy chọn hội thoại");
    moreBtn.innerHTML = DOTS_SVG;
    moreBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this._openContextMenu(conv, moreBtn, row);
    });

    actions.append(pinBtn, moreBtn);
    row.append(titleSpan, actions);

    row.addEventListener("click", () => {
      this._closeMobileDrawer();
      this.openConversation(conv.id);
    });

    return row;
  }

  _renderLists() {
    if (!this.pinnedList || !this.recentList) return;
    const pinned = this.conversations.filter((c) => c.pinned);
    const recent = this.conversations.filter((c) => !c.pinned);

    this.pinnedList.innerHTML = "";
    this.recentList.innerHTML = "";

    if (this.pinnedSection) {
      this.pinnedSection.classList.toggle("hidden", pinned.length === 0);
    }
    for (const c of pinned) {
      this.pinnedList.appendChild(this._createHistoryRow(c));
    }
    for (const c of recent) {
      this.recentList.appendChild(this._createHistoryRow(c));
    }
    if (this.emptyNote) {
      this.emptyNote.classList.toggle("hidden", pinned.length > 0 || recent.length > 0);
    }
  }

  _openContextMenu(conv, anchorBtn, rowEl) {
    const alreadyOpen = this._contextTarget && this._contextTarget.id === conv.id && !this.ctxMenu.classList.contains("hidden");
    this.closeAllPopovers();
    if (alreadyOpen) return;

    this._contextTarget = conv;
    rowEl.classList.add("menu-open");
    if (this.ctxPinLabel) {
      this.ctxPinLabel.textContent = conv.pinned ? "Bỏ ghim" : "Ghim";
    }

    this.ctxMenu.classList.remove("hidden");
    const rect = anchorBtn.getBoundingClientRect();
    const menuRect = this.ctxMenu.getBoundingClientRect();
    const margin = 10;

    let left = rect.right + 6;
    if (left + menuRect.width > window.innerWidth - margin) {
      left = Math.max(margin, rect.left - menuRect.width - 4);
    }
    let top = rect.top - 4;
    if (top + menuRect.height > window.innerHeight - margin) {
      top = Math.max(margin, window.innerHeight - menuRect.height - margin);
    }
    this.ctxMenu.style.left = `${left}px`;
    this.ctxMenu.style.top = `${top}px`;
  }

  openSearchModal() {
    this.closeAllPopovers();
    this._closeMobileDrawer();
    if (!this.searchOverlay) return;
    this.searchOverlay.classList.remove("hidden");
    if (this.searchModalInput) {
      this.searchModalInput.value = "";
      requestAnimationFrame(() => this.searchModalInput.focus());
    }
    this._runSearch("");
  }

  closeSearch() {
    if (this.searchOverlay) this.searchOverlay.classList.add("hidden");
    this._searchFocusIdx = -1;
  }

  _moveSearchFocus(delta) {
    if (!this.searchResultsList) return;
    const btns = Array.from(this.searchResultsList.querySelectorAll(".search-result-item"));
    if (!btns.length) return;
    this._searchFocusIdx = (this._searchFocusIdx + delta + btns.length) % btns.length;
    btns.forEach((b, i) => b.classList.toggle("is-focused", i === this._searchFocusIdx));
    btns[this._searchFocusIdx].scrollIntoView({ block: "nearest" });
  }

  async _runSearch(query) {
    if (!this.searchResultsList) return;
    try {
      const url = query
        ? `/api/conversations?q=${encodeURIComponent(query)}`
        : "/api/conversations";
      const resp = await fetch(url);
      if (!resp.ok) return;
      const data = await resp.json();
      const items = Array.isArray(data.conversations) ? data.conversations : [];
      this._renderSearchResults(items, query);
    } catch (err) {
      console.warn("Search conversations failed:", err);
    }
  }

  _renderSearchResults(items, query) {
    this.searchResultsList.innerHTML = "";
    this._searchFocusIdx = 0;

    if (this.searchSectionTitle) {
      this.searchSectionTitle.textContent = query
        ? `Kết quả tìm kiếm (${items.length})`
        : "Trò chuyện gần đây";
    }

    if (!query) {
      const newRow = document.createElement("button");
      newRow.type = "button";
      newRow.className = "search-result-item is-new";
      newRow.innerHTML = `<span class="search-result-ico" aria-hidden="true">${NEW_CHAT_SVG}</span><span class="search-result-content"><span class="search-result-top"><span class="search-result-title">Trò chuyện mới</span></span></span>`;
      newRow.addEventListener("click", () => {
        this.closeSearch();
        this.resetToNewDraft();
        this.onNewConversation();
      });
      this.searchResultsList.appendChild(newRow);
    }

    for (const conv of items) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "search-result-item";
      btn.setAttribute("role", "option");

      const ico = document.createElement("span");
      ico.className = "search-result-ico";
      ico.setAttribute("aria-hidden", "true");
      ico.innerHTML = conv.pinned ? PIN_SVG : CHAT_BUBBLE_SVG;

      const content = document.createElement("span");
      content.className = "search-result-content";

      const top = document.createElement("span");
      top.className = "search-result-top";
      const titleSpan = document.createElement("span");
      titleSpan.className = "search-result-title";
      appendHighlighted(titleSpan, conv.title, query);
      const timeSpan = document.createElement("span");
      timeSpan.className = "search-result-time";
      timeSpan.textContent = formatRelativeDate(conv.updatedAt);
      top.append(titleSpan, timeSpan);
      content.appendChild(top);

      const snippetText = query ? conv.matchedSnippet || conv.preview : conv.preview;
      if (snippetText) {
        const snip = document.createElement("span");
        snip.className = "search-result-snippet";
        appendHighlighted(snip, snippetText, query);
        content.appendChild(snip);
      }

      btn.append(ico, content);
      btn.addEventListener("click", () => {
        this.closeSearch();
        this.openConversation(conv.id, conv.matchedMessageId || null);
      });
      this.searchResultsList.appendChild(btn);
    }

    const totalShown = this.searchResultsList.children.length;
    if (this.searchEmptyState) {
      this.searchEmptyState.classList.toggle("hidden", totalShown > 0);
    }
    const first = this.searchResultsList.querySelector(".search-result-item");
    if (first) first.classList.add("is-focused");
  }

  openRenameModal(convId, currentTitle) {
    this._renameTargetId = convId;
    if (this.renameInput) {
      this.renameInput.value = currentTitle || "";
    }
    if (this.renameOverlay) {
      this.renameOverlay.classList.remove("hidden");
      requestAnimationFrame(() => {
        this.renameInput.focus();
        this.renameInput.select();
      });
    }
  }

  openDeleteModal(convId, title) {
    this._deleteTargetId = convId;
    if (this.deleteTargetName) {
      this.deleteTargetName.textContent = `"${title || DEFAULT_TITLE}"`;
    }
    if (this.deleteOverlay) {
      this.deleteOverlay.classList.remove("hidden");
    }
  }

  async ensureActiveConversation() {
    if (this.activeConvId) return this.activeConvId;
    if (this._creatingPromise) return this._creatingPromise;

    const meta = this.getSessionMeta();
    this._creatingPromise = fetch("/api/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: DEFAULT_TITLE,
        mode: meta.mode,
        sourceLang: meta.sourceLang,
        targetLang: meta.targetLang,
      }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((conv) => {
        if (conv && conv.id) {
          this.activeConvId = conv.id;
          this.setActiveTitle(conv.title);
          this.conversations.unshift(conv);
          this._renderLists();
          return conv.id;
        }
        return null;
      })
      .catch((err) => {
        console.warn("Could not create conversation:", err);
        return null;
      })
      .finally(() => {
        this._creatingPromise = null;
      });
    return this._creatingPromise;
  }

  async persistTurn(msg) {
    if (!msg || (!msg.originalText && !msg.translatedText)) return;
    const convId = await this.ensureActiveConversation();
    if (!convId) return;
    try {
      const resp = await fetch(
        `/api/conversations/${encodeURIComponent(convId)}/messages/${encodeURIComponent(msg.id)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            turnId: msg.turnId || msg.id,
            speaker: msg.speaker || "unknown",
            speakerManual: Boolean(msg.speakerManual),
            originalText: msg.originalText || "",
            translatedText: msg.translatedText || "",
            sourceLanguage: msg.sourceLanguage || "",
            targetLanguage: msg.targetLanguage || "",
            timestamp: msg.timestamp || Date.now(),
            status: msg.status || "completed",
          }),
        }
      );
      if (!resp.ok) return;
      const saved = await resp.json();
      if (saved.conversationTitle && saved.conversationTitle !== this.activeConvTitle) {
        this.setActiveTitle(saved.conversationTitle);
        await this.refreshList();
      }
    } catch (err) {
      console.warn("Failed to save message turn:", err);
    }
  }

  async openConversation(convId, focusMessageId = null) {
    try {
      const resp = await fetch(`/api/conversations/${encodeURIComponent(convId)}`);
      if (!resp.ok) return;
      const conv = await resp.json();
      this.activeConvId = conv.id;
      this.setActiveTitle(conv.title);
      this._renderLists();
      this.onLoadConversation(conv, focusMessageId);
    } catch (err) {
      console.warn("Failed to open conversation:", err);
    }
  }

  async togglePin(convId, pinned) {
    try {
      const resp = await fetch(`/api/conversations/${encodeURIComponent(convId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pinned: Boolean(pinned) }),
      });
      if (resp.ok) {
        await this.refreshList();
      }
    } catch (err) {
      console.warn("Failed to pin conversation:", err);
    }
  }

  async renameConversation(convId, title) {
    try {
      const resp = await fetch(`/api/conversations/${encodeURIComponent(convId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
      });
      if (resp.ok) {
        if (convId === this.activeConvId) this.setActiveTitle(title);
        await this.refreshList();
      }
    } catch (err) {
      console.warn("Failed to rename conversation:", err);
    }
  }

  async deleteConversation(convId) {
    try {
      const resp = await fetch(`/api/conversations/${encodeURIComponent(convId)}`, {
        method: "DELETE",
      });
      if (resp.ok) {
        if (convId === this.activeConvId) {
          this.resetToNewDraft();
          this.onNewConversation();
        }
        await this.refreshList();
      }
    } catch (err) {
      console.warn("Failed to delete conversation:", err);
    }
  }
}
