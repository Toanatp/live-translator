/**
 * KnowledgeAdminController — Subiz-inspired Admin UI for Live Translator
 * Knowledge Base (Documents, Q&As, File Import, Scenarios/Instructions, & Live Tester).
 */

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KB`;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function normSearch(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase();
}

export class KnowledgeAdminController {
  constructor({ onStatusUpdated } = {}) {
    this.onStatusUpdated = onStatusUpdated || (() => {});
    this.data = { documents: [], qas: [], scenarios: [], stats: {} };
    this.loaded = false;
    this.drawerState = null;
    this.selectedDocs = new Map(); // key `${kind}:${id}` -> { id, kind, title }
    this.selectedScens = new Set(); // id
    this._visibleDocs = [];
    this._visibleScens = [];
    this._confirmResolve = null;

    this.docsList = document.getElementById("kbDocsList");
    this.docsSearch = document.getElementById("kbDocsSearch");
    this.docsFilter = document.getElementById("kbDocsTypeFilter");
    this.docsCountBadge = document.getElementById("kbDocsCountBadge");
    this.docsSelectAll = document.getElementById("kbDocsSelectAll");
    this.docsBulkBar = document.getElementById("kbDocsBulkBar");
    this.docsBulkCount = document.getElementById("kbDocsBulkCount");
    this.docsBulkClear = document.getElementById("kbDocsBulkClear");
    this.docsBulkDelete = document.getElementById("kbDocsBulkDelete");

    this.scensList = document.getElementById("kbScenariosList");
    this.scensSearch = document.getElementById("kbScenariosSearch");
    this.scensFilter = document.getElementById("kbScenariosFilter");
    this.scensCountBadge = document.getElementById("kbScenariosCountBadge");
    this.scensSelectAll = document.getElementById("kbScensSelectAll");
    this.scensBulkBar = document.getElementById("kbScensBulkBar");
    this.scensBulkCount = document.getElementById("kbScensBulkCount");
    this.scensBulkClear = document.getElementById("kbScensBulkClear");
    this.scensBulkDelete = document.getElementById("kbScensBulkDelete");

    this.confirmBackdrop = document.getElementById("kbConfirmBackdrop");
    this.confirmTitle = document.getElementById("kbConfirmTitle");
    this.confirmDesc = document.getElementById("kbConfirmDesc");
    this.confirmCancel = document.getElementById("kbConfirmCancel");
    this.confirmOk = document.getElementById("kbConfirmOk");

    this.addMenuWrap = document.getElementById("kbAddMenuWrap");
    this.addKnowledgeBtn = document.getElementById("kbAddKnowledgeBtn");
    this.addMenu = document.getElementById("kbAddMenu");
    this.addScenarioBtn = document.getElementById("kbAddScenarioBtn");

    this.drawerBackdrop = document.getElementById("kbDrawerBackdrop");
    this.drawerTitle = document.getElementById("kbDrawerTitle");
    this.drawerBody = document.getElementById("kbDrawerBody");
    this.drawerStatus = document.getElementById("kbDrawerStatus");
    this.drawerSaveBtn = document.getElementById("kbDrawerSave");
    this.drawerCancelBtn = document.getElementById("kbDrawerCancel");
    this.drawerCloseBtn = document.getElementById("kbDrawerClose");

    this._bindEvents();
  }

  _bindEvents() {
    // Sub-tabs (Tài liệu | Tình huống | Thử nghiệm)
    for (const btn of document.querySelectorAll("[data-kb-subtab]")) {
      btn.addEventListener("click", () => {
        const target = btn.dataset.kbSubtab;
        for (const b of document.querySelectorAll("[data-kb-subtab]")) {
          const active = b.dataset.kbSubtab === target;
          b.classList.toggle("active", active);
          b.setAttribute("aria-selected", String(active));
        }
        for (const pane of document.querySelectorAll("[data-kb-subpane]")) {
          pane.classList.toggle("active", pane.dataset.kbSubpane === target);
        }
      });
    }

    if (this.docsSearch) this.docsSearch.addEventListener("input", () => this.renderDocs());
    if (this.docsFilter) this.docsFilter.addEventListener("change", () => this.renderDocs());
    if (this.scensSearch) this.scensSearch.addEventListener("input", () => this.renderScenarios());
    if (this.scensFilter) this.scensFilter.addEventListener("change", () => this.renderScenarios());

    // "+ Thêm kiến thức" dropdown
    if (this.addKnowledgeBtn && this.addMenu) {
      this.addKnowledgeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const willOpen = this.addMenu.classList.contains("hidden");
        this.addMenu.classList.toggle("hidden", !willOpen);
        this.addKnowledgeBtn.setAttribute("aria-expanded", String(willOpen));
      });
      for (const item of this.addMenu.querySelectorAll("[data-kb-action]")) {
        item.addEventListener("click", () => {
          this.addMenu.classList.add("hidden");
          this.addKnowledgeBtn.setAttribute("aria-expanded", "false");
          const action = item.dataset.kbAction;
          if (action === "new-doc") this.openDocDrawer(null);
          else if (action === "new-qa") this.openQaDrawer(null);
          else if (action === "upload-file") this.openUploadDrawer();
        });
      }
      document.addEventListener("click", (e) => {
        if (!this.addMenu.classList.contains("hidden") && this.addMenuWrap && !this.addMenuWrap.contains(e.target)) {
          this.addMenu.classList.add("hidden");
          this.addKnowledgeBtn.setAttribute("aria-expanded", "false");
        }
      });
    }

    if (this.addScenarioBtn) {
      this.addScenarioBtn.addEventListener("click", () => this.openScenarioDrawer(null));
    }

    // Drawer close/save
    if (this.drawerCloseBtn) this.drawerCloseBtn.addEventListener("click", () => this.closeDrawer());
    if (this.drawerCancelBtn) this.drawerCancelBtn.addEventListener("click", () => this.closeDrawer());
    if (this.drawerBackdrop) {
      this.drawerBackdrop.addEventListener("click", (e) => {
        if (e.target === this.drawerBackdrop) this.closeDrawer();
      });
    }
    if (this.drawerSaveBtn) {
      this.drawerSaveBtn.addEventListener("click", () => this._handleDrawerSave());
    }

    // Bulk selection & confirm dialog bindings
    if (this.docsSelectAll) {
      this.docsSelectAll.addEventListener("change", () => {
        const checked = this.docsSelectAll.checked;
        for (const item of this._visibleDocs) {
          const key = `${item.kind}:${item.id}`;
          if (checked) this.selectedDocs.set(key, { id: item.id, kind: item.kind, title: item.title });
          else this.selectedDocs.delete(key);
        }
        this.renderDocs();
      });
    }
    if (this.docsBulkClear) {
      this.docsBulkClear.addEventListener("click", () => {
        this.selectedDocs.clear();
        this.renderDocs();
      });
    }
    if (this.docsBulkDelete) {
      this.docsBulkDelete.addEventListener("click", () => this._bulkDeleteDocs());
    }

    if (this.scensSelectAll) {
      this.scensSelectAll.addEventListener("change", () => {
        const checked = this.scensSelectAll.checked;
        for (const scen of this._visibleScens) {
          if (checked) this.selectedScens.add(scen.id);
          else this.selectedScens.delete(scen.id);
        }
        this.renderScenarios();
      });
    }
    if (this.scensBulkClear) {
      this.scensBulkClear.addEventListener("click", () => {
        this.selectedScens.clear();
        this.renderScenarios();
      });
    }
    if (this.scensBulkDelete) {
      this.scensBulkDelete.addEventListener("click", () => this._bulkDeleteScenarios());
    }

    const resolveConfirm = (val) => {
      if (this.confirmBackdrop) this.confirmBackdrop.classList.add("hidden");
      const fn = this._confirmResolve;
      this._confirmResolve = null;
      if (fn) fn(val);
    };
    if (this.confirmCancel) this.confirmCancel.addEventListener("click", () => resolveConfirm(false));
    if (this.confirmOk) this.confirmOk.addEventListener("click", () => resolveConfirm(true));
    if (this.confirmBackdrop) {
      this.confirmBackdrop.addEventListener("click", (e) => {
        if (e.target === this.confirmBackdrop) resolveConfirm(false);
      });
    }
  }

  _askConfirm({ title = "Xác nhận xóa", message = "", confirmLabel = "Xóa" }) {
    if (!this.confirmBackdrop) {
      return Promise.resolve(window.confirm(message || title));
    }
    if (this.confirmTitle) this.confirmTitle.textContent = title;
    if (this.confirmDesc) this.confirmDesc.textContent = message;
    if (this.confirmOk) this.confirmOk.textContent = confirmLabel;
    this.confirmBackdrop.classList.remove("hidden");
    return new Promise((resolve) => {
      this._confirmResolve = resolve;
    });
  }

  _syncDocsSelectionUi() {
    const count = this.selectedDocs.size;
    if (this.docsBulkBar) this.docsBulkBar.classList.toggle("hidden", count === 0);
    if (this.docsBulkCount) this.docsBulkCount.textContent = `Đã chọn ${count} tài liệu`;
    if (this.docsBulkDelete) this.docsBulkDelete.textContent = `Xóa đã chọn (${count})`;
    if (this.docsSelectAll) {
      const visTotal = this._visibleDocs.length;
      const visSelected = this._visibleDocs.filter((it) => this.selectedDocs.has(`${it.kind}:${it.id}`)).length;
      this.docsSelectAll.checked = visTotal > 0 && visSelected === visTotal;
      this.docsSelectAll.indeterminate = visSelected > 0 && visSelected < visTotal;
    }
  }

  _syncScensSelectionUi() {
    const count = this.selectedScens.size;
    if (this.scensBulkBar) this.scensBulkBar.classList.toggle("hidden", count === 0);
    if (this.scensBulkCount) this.scensBulkCount.textContent = `Đã chọn ${count} tình huống`;
    if (this.scensBulkDelete) this.scensBulkDelete.textContent = `Xóa đã chọn (${count})`;
    if (this.scensSelectAll) {
      const visTotal = this._visibleScens.length;
      const visSelected = this._visibleScens.filter((s) => this.selectedScens.has(s.id)).length;
      this.scensSelectAll.checked = visTotal > 0 && visSelected === visTotal;
      this.scensSelectAll.indeterminate = visSelected > 0 && visSelected < visTotal;
    }
  }

  async load(force = false) {
    if (this.loaded && !force) return;
    try {
      const resp = await fetch("/api/knowledge/items");
      if (!resp.ok) return;
      this.data = await resp.json();
      this.loaded = true;
      this._updateBadges();
      this.renderDocs();
      this.renderScenarios();
    } catch (err) {
      console.warn("Failed to load knowledge items:", err);
    }
  }

  _updateBadges() {
    const docTotal = (this.data.documents || []).length + (this.data.qas || []).length;
    const scenTotal = (this.data.scenarios || []).length;
    if (this.docsCountBadge) this.docsCountBadge.textContent = String(docTotal);
    if (this.scensCountBadge) this.scensCountBadge.textContent = String(scenTotal);
  }

  renderDocs() {
    if (!this.docsList) return;
    const q = normSearch(this.docsSearch ? this.docsSearch.value : "");
    const typeFilter = this.docsFilter ? this.docsFilter.value : "all";

    const items = [
      ...(this.data.documents || []).map((d) => ({ ...d, kind: "document" })),
      ...(this.data.qas || []).map((qa) => ({ ...qa, kind: "qa" })),
    ].filter((item) => {
      if (typeFilter !== "all" && item.kind !== typeFilter) return false;
      if (!q) return true;
      const hay = normSearch(
        `${item.title || ""} ${item.question || ""} ${(item.similarQuestions || []).join(" ")} ${item.content || ""} ${item.answer || ""}`
      );
      return hay.includes(q);
    });

    this._visibleDocs = items;
    if (!items.length) {
      this.docsList.innerHTML = `<div class="kb-empty-row">${q ? "Không tìm thấy tài liệu phù hợp." : "Chưa có tài liệu nào. Nhấn \"+ Thêm kiến thức\" để bắt đầu."}</div>`;
      this._syncDocsSelectionUi();
      return;
    }

    this.docsList.innerHTML = "";
    for (const item of items) {
      const key = `${item.kind}:${item.id}`;
      const isSelected = this.selectedDocs.has(key);
      const row = document.createElement("div");
      row.className = "kb-list-row kb-docs-grid" + (isSelected ? " is-selected" : "");

      const checkCol = document.createElement("label");
      checkCol.className = "kb-check-cell";
      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.className = "kb-checkbox";
      chk.checked = isSelected;
      chk.setAttribute("aria-label", `Chọn ${item.title}`);
      chk.addEventListener("change", () => {
        if (chk.checked) this.selectedDocs.set(key, { id: item.id, kind: item.kind, title: item.title });
        else this.selectedDocs.delete(key);
        row.classList.toggle("is-selected", chk.checked);
        this._syncDocsSelectionUi();
      });
      checkCol.appendChild(chk);

      const titleCol = document.createElement("div");
      titleCol.className = "kb-row-main";
      const icon = item.kind === "qa"
        ? '<span class="kb-kind-ico kb-kind-qa" aria-hidden="true">?</span>'
        : '<span class="kb-kind-ico kb-kind-doc" aria-hidden="true">📄</span>';
      const subtitle = item.kind === "qa"
        ? (item.similarQuestions && item.similarQuestions.length ? `${item.similarQuestions.length} câu hỏi tương tự` : "Hỏi–Đáp trực tiếp")
        : `${item.chunkCount || 1} đoạn huấn luyện`;
      titleCol.innerHTML = `${icon}<div class="kb-row-text"><strong>${escapeHtml(item.title)}</strong><small>${escapeHtml(subtitle)}</small></div>`;
      titleCol.addEventListener("click", () => {
        if (item.kind === "qa") this.openQaDrawer(item);
        else this.openDocDrawer(item);
      });

      const typeCol = document.createElement("div");
      typeCol.innerHTML = item.kind === "qa"
        ? '<span class="kb-tag kb-tag-purple">Hỏi–Đáp</span>'
        : '<span class="kb-tag kb-tag-blue">Văn bản</span>';

      const sizeCol = document.createElement("div");
      sizeCol.className = "kb-row-muted";
      sizeCol.textContent = formatSize(item.sizeBytes);

      const statusCol = document.createElement("div");
      statusCol.innerHTML = '<span class="kb-status-ready">Sẵn sàng</span>';

      const actCol = document.createElement("div");
      actCol.className = "kb-row-actions";
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "row-icon-btn";
      editBtn.title = "Chỉnh sửa";
      editBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>';
      editBtn.addEventListener("click", () => {
        if (item.kind === "qa") this.openQaDrawer(item);
        else this.openDocDrawer(item);
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "row-icon-btn danger";
      delBtn.title = "Xóa";
      delBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>';
      delBtn.addEventListener("click", () => this._deleteDocOrQa(item));

      actCol.append(editBtn, delBtn);
      row.append(checkCol, titleCol, typeCol, sizeCol, statusCol, actCol);
      this.docsList.appendChild(row);
    }
    this._syncDocsSelectionUi();
  }

  renderScenarios() {
    if (!this.scensList) return;
    const q = normSearch(this.scensSearch ? this.scensSearch.value : "");
    const filter = this.scensFilter ? this.scensFilter.value : "all";

    const items = (this.data.scenarios || []).filter((s) => {
      if (filter === "topic" && s.triggerMode !== "topic") return false;
      if (filter === "always" && s.triggerMode !== "always") return false;
      if (filter === "enabled" && !s.enabled) return false;
      if (filter === "disabled" && s.enabled) return false;
      if (!q) return true;
      const hay = normSearch(`${s.name} ${s.whenToApply || ""} ${(s.examples || []).join(" ")} ${s.instruction || ""}`);
      return hay.includes(q);
    });

    this._visibleScens = items;
    if (!items.length) {
      this.scensList.innerHTML = `<div class="kb-empty-row">${q ? "Không tìm thấy tình huống phù hợp." : "Chưa có tình huống nào. Nhấn \"+ Thêm chỉ dẫn\" để tạo mới."}</div>`;
      this._syncScensSelectionUi();
      return;
    }

    this.scensList.innerHTML = "";
    for (const scen of items) {
      const isSelected = this.selectedScens.has(scen.id);
      const row = document.createElement("div");
      row.className =
        "kb-list-row kb-scens-grid" +
        (scen.enabled ? "" : " is-disabled") +
        (isSelected ? " is-selected" : "");

      const checkCol = document.createElement("label");
      checkCol.className = "kb-check-cell";
      const rowChk = document.createElement("input");
      rowChk.type = "checkbox";
      rowChk.className = "kb-checkbox";
      rowChk.checked = isSelected;
      rowChk.setAttribute("aria-label", `Chọn ${scen.name}`);
      rowChk.addEventListener("change", () => {
        if (rowChk.checked) this.selectedScens.add(scen.id);
        else this.selectedScens.delete(scen.id);
        row.classList.toggle("is-selected", rowChk.checked);
        this._syncScensSelectionUi();
      });
      checkCol.appendChild(rowChk);

      const mainCol = document.createElement("div");
      mainCol.className = "kb-row-main";
      const subText = scen.triggerMode === "always"
        ? "Quy tắc cốt lõi — luôn áp dụng cho mọi câu trả lời"
        : (scen.whenToApply || `${(scen.examples || []).length} câu ví dụ kích hoạt`);
      const escBadge = scen.escalateToHuman ? '<span class="kb-mini-warn">Chuyển NV</span>' : "";
      mainCol.innerHTML = `<div class="kb-row-text"><strong>${escapeHtml(scen.name)} ${escBadge}</strong><small>${escapeHtml(subText)}</small></div>`;
      mainCol.addEventListener("click", () => this.openScenarioDrawer(scen));

      const trigCol = document.createElement("div");
      trigCol.innerHTML = scen.triggerMode === "always"
        ? '<span class="kb-tag kb-tag-amber">Luôn áp dụng</span>'
        : '<span class="kb-tag kb-tag-blue">Theo chủ đề</span>';

      const toggleCol = document.createElement("div");
      const toggleLabel = document.createElement("label");
      toggleLabel.className = "ptt-toggle";
      toggleLabel.title = scen.enabled ? "Đang bật — nhấn để tắt" : "Đang tắt — nhấn để bật";
      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.checked = Boolean(scen.enabled);
      chk.addEventListener("change", () => this._toggleScenario(scen, chk.checked));
      const slider = document.createElement("span");
      slider.className = "ptt-slider";
      toggleLabel.append(chk, slider);
      toggleCol.appendChild(toggleLabel);

      const actCol = document.createElement("div");
      actCol.className = "kb-row-actions";
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "row-icon-btn";
      editBtn.title = "Chỉnh sửa chỉ dẫn";
      editBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>';
      editBtn.addEventListener("click", () => this.openScenarioDrawer(scen));

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "row-icon-btn danger";
      delBtn.title = "Xóa tình huống";
      delBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>';
      delBtn.addEventListener("click", () => this._deleteScenario(scen));

      actCol.append(editBtn, delBtn);
      row.append(checkCol, mainCol, trigCol, toggleCol, actCol);
      this.scensList.appendChild(row);
    }
    this._syncScensSelectionUi();
  }

  // --- Drawer Editors ---

  _openDrawer(title, saveLabel = "Lưu") {
    if (!this.drawerBackdrop) return;
    if (this.drawerTitle) this.drawerTitle.textContent = title;
    if (this.drawerSaveBtn) {
      this.drawerSaveBtn.textContent = saveLabel;
      this.drawerSaveBtn.disabled = false;
    }
    if (this.drawerStatus) this.drawerStatus.textContent = "";
    this.drawerBackdrop.classList.remove("hidden");
  }

  closeDrawer() {
    this.drawerState = null;
    if (this.drawerBackdrop) this.drawerBackdrop.classList.add("hidden");
  }

  openDocDrawer(doc) {
    this.drawerState = { mode: "doc", id: doc ? doc.id : null };
    this._openDrawer(doc ? "Chỉnh sửa tài liệu" : "Soạn tài liệu", doc ? "Cập nhật" : "Lưu tài liệu");
    this.drawerBody.innerHTML = `
      <div class="kb-form-group">
        <label for="kbDocTitle">Tiêu đề tài liệu <span class="kb-req">*</span></label>
        <input type="text" id="kbDocTitle" class="kb-input" placeholder="VD: Bảng giá thay pin iPhone 15 Pro Max" value="${escapeHtml(doc ? doc.title : "")}">
      </div>
      <div class="kb-form-group kb-form-grow">
        <label for="kbDocContent">Nội dung tài liệu <span class="kb-req">*</span></label>
        <textarea id="kbDocContent" class="kb-textarea kb-textarea-lg" placeholder="Nhập thông tin bảng giá, chính sách, quy trình… Hệ thống sẽ tự tách đoạn để AI tra cứu chính xác.">${escapeHtml(doc ? doc.content : "")}</textarea>
      </div>
    `;
    const titleEl = document.getElementById("kbDocTitle");
    if (titleEl) titleEl.focus();
  }

  openQaDrawer(qa) {
    this.drawerState = { mode: "qa", id: qa ? qa.id : null };
    this._openDrawer(qa ? "Chỉnh sửa Hỏi–Đáp" : "Thêm Hỏi–Đáp", qa ? "Cập nhật" : "Lưu Hỏi–Đáp");
    const sims = (qa && qa.similarQuestions && qa.similarQuestions.length) ? qa.similarQuestions : [""];

    this.drawerBody.innerHTML = `
      <div class="kb-form-group">
        <label for="kbQaQuestion">Câu hỏi chính <span class="kb-req">*</span></label>
        <input type="text" id="kbQaQuestion" class="kb-input" placeholder="VD: Giá niêm yết đã bao gồm công thay và VAT chưa?" value="${escapeHtml(qa ? qa.question : "")}">
      </div>
      <div class="kb-form-group">
        <label>Câu hỏi tương tự</label>
        <div class="kb-dynamic-list" id="kbQaSimilarList"></div>
        <button type="button" class="kb-add-inline-btn" id="kbQaAddSimBtn">+ Câu hỏi tương tự</button>
      </div>
      <div class="kb-form-group kb-form-grow">
        <label for="kbQaAnswer">Câu trả lời <span class="kb-req">*</span></label>
        <textarea id="kbQaAnswer" class="kb-textarea kb-textarea-md" placeholder="Nhập câu trả lời chuẩn để AI dựa vào đó gợi ý hoặc đọc cho khách…">${escapeHtml(qa ? qa.answer : "")}</textarea>
      </div>
    `;

    const listEl = document.getElementById("kbQaSimilarList");
    const addRow = (val = "") => {
      const idx = listEl.children.length + 1;
      const row = document.createElement("div");
      row.className = "kb-dynamic-row";
      row.innerHTML = `
        <input type="text" class="kb-input kb-sim-input" placeholder="Câu hỏi tương tự ${idx}" value="${escapeHtml(val)}">
        <button type="button" class="row-icon-btn danger" title="Xóa dòng" aria-label="Xóa dòng">✕</button>
      `;
      row.querySelector("button").addEventListener("click", () => row.remove());
      listEl.appendChild(row);
    };
    for (const s of sims) addRow(s);
    document.getElementById("kbQaAddSimBtn").addEventListener("click", () => addRow(""));
  }

  openUploadDrawer() {
    this.drawerState = { mode: "upload", file: null };
    this._openDrawer("Tải file tài liệu lên", "Nhập vào kho");
    this.drawerBody.innerHTML = `
      <div class="kb-upload-zone" id="kbUploadZone">
        <div class="kb-upload-ico" aria-hidden="true">⬆</div>
        <strong id="kbUploadFileName">Chọn tệp .TXT, .MD, .CSV hoặc .JSON (Subiz)</strong>
        <span>Hỗ trợ tài liệu văn bản thuần hoặc tệp xuất trực tiếp từ Subiz (tinh_huong.csv, tai_lieu.csv, subiz_training.json).</span>
        <label class="cg-pill-btn kb-upload-pick">
          Chọn file
          <input type="file" id="kbUploadFileInput" accept=".txt,.md,.csv,.json" hidden>
        </label>
      </div>
    `;
    const fileInput = document.getElementById("kbUploadFileInput");
    const fileLabel = document.getElementById("kbUploadFileName");
    fileInput.addEventListener("change", () => {
      const f = fileInput.files && fileInput.files[0];
      if (!f) return;
      this.drawerState.file = f;
      fileLabel.textContent = `Đã chọn: ${f.name} (${formatSize(f.size)})`;
    });
  }

  openScenarioDrawer(scen) {
    this.drawerState = { mode: "scenario", id: scen ? scen.id : null };
    this._openDrawer(scen ? "Chỉnh sửa chỉ dẫn tình huống" : "Thêm chỉ dẫn tình huống", scen ? "Cập nhật" : "Thêm chỉ dẫn");
    const enabled = scen ? Boolean(scen.enabled) : true;
    const triggerMode = scen ? (scen.triggerMode || "topic") : "topic";
    const examples = (scen && scen.examples && scen.examples.length) ? scen.examples : [""];
    const escalate = scen ? Boolean(scen.escalateToHuman) : false;

    this.drawerBody.innerHTML = `
      <div class="kb-section-card kb-toggle-card">
        <div>
          <strong>Bật chỉ dẫn</strong>
          <small>Nhân viên AI sẽ áp dụng chỉ dẫn này ngay khi lưu.</small>
        </div>
        <label class="ptt-toggle">
          <input type="checkbox" id="kbScenEnabled" ${enabled ? "checked" : ""}>
          <span class="ptt-slider"></span>
        </label>
      </div>

      <div class="kb-section-card">
        <div class="kb-card-title">Thông tin chỉ dẫn</div>
        <div class="kb-form-group">
          <label for="kbScenName">Tên chỉ dẫn <span class="kb-req">*</span></label>
          <input type="text" id="kbScenName" class="kb-input" placeholder="VD: Báo giá thay pin / Đặt lịch kiểm tra" value="${escapeHtml(scen ? scen.name : "")}">
        </div>
      </div>

      <div class="kb-section-card">
        <div class="kb-card-title">Khi nào áp dụng?</div>
        <div class="kb-form-group">
          <label for="kbScenTriggerMode">Kích hoạt</label>
          <select id="kbScenTriggerMode" class="kb-input">
            <option value="topic" ${triggerMode === "topic" ? "selected" : ""}>Khi khách nhắc đến một chủ đề</option>
            <option value="always" ${triggerMode === "always" ? "selected" : ""}>Mỗi khi khách nói (Luôn áp dụng)</option>
          </select>
        </div>
        <div id="kbScenTopicFields" class="${triggerMode === "always" ? "hidden" : ""}">
          <div class="kb-form-group">
            <label for="kbScenWhen">Mô tả chủ đề áp dụng</label>
            <textarea id="kbScenWhen" class="kb-textarea kb-textarea-sm" placeholder="VD: Áp dụng khi khách hỏi giá thay pin, tình trạng chai pin hoặc thời gian bảo hành pin…">${escapeHtml(scen ? scen.whenToApply : "")}</textarea>
          </div>
          <div class="kb-form-group">
            <label>Câu ví dụ khách hay hỏi</label>
            <div class="kb-dynamic-list" id="kbScenExamplesList"></div>
            <button type="button" class="kb-add-inline-btn" id="kbScenAddExBtn">+ Thêm câu ví dụ</button>
          </div>
        </div>
      </div>

      <div class="kb-section-card">
        <div class="kb-card-title">Bot cần làm gì?</div>
        <div class="kb-form-group">
          <label for="kbScenInstruction">Làm theo chỉ dẫn <span class="kb-req">*</span></label>
          <textarea id="kbScenInstruction" class="kb-textarea kb-textarea-md" placeholder="Viết hướng dẫn chi tiết cách AI tư vấn, hỏi thêm triệu chứng hoặc báo giá…">${escapeHtml(scen ? scen.instruction : "")}</textarea>
        </div>
        <div class="kb-form-group">
          <label for="kbScenExtraContext">Cung cấp ngữ cảnh bổ sung (tùy chọn)</label>
          <textarea id="kbScenExtraContext" class="kb-textarea kb-textarea-sm" placeholder="Thông tin phụ trợ hoặc lưu ý riêng cho tình huống này…">${escapeHtml(scen ? scen.extraContext : "")}</textarea>
        </div>
        <div class="kb-inline-switch-row">
          <div>
            <strong>Chuyển nhân viên thật</strong>
            <small>Đánh dấu cần kỹ thuật viên kiểm tra trực tiếp (Chế độ 2 hiện cảnh báo, Chế độ 3 mời nhân viên hỗ trợ)</small>
          </div>
          <label class="ptt-toggle">
            <input type="checkbox" id="kbScenEscalate" ${escalate ? "checked" : ""}>
            <span class="ptt-slider"></span>
          </label>
        </div>
      </div>
    `;

    const trigSelect = document.getElementById("kbScenTriggerMode");
    const topicFields = document.getElementById("kbScenTopicFields");
    trigSelect.addEventListener("change", () => {
      topicFields.classList.toggle("hidden", trigSelect.value === "always");
    });

    const exList = document.getElementById("kbScenExamplesList");
    const addExRow = (val = "") => {
      const idx = exList.children.length + 1;
      const row = document.createElement("div");
      row.className = "kb-dynamic-row";
      row.innerHTML = `
        <input type="text" class="kb-input kb-ex-input" placeholder="Ví dụ ${idx}" value="${escapeHtml(val)}">
        <button type="button" class="row-icon-btn danger" title="Xóa dòng" aria-label="Xóa dòng">✕</button>
      `;
      row.querySelector("button").addEventListener("click", () => row.remove());
      exList.appendChild(row);
    };
    for (const ex of examples) addExRow(ex);
    document.getElementById("kbScenAddExBtn").addEventListener("click", () => addExRow(""));
  }

  async _handleDrawerSave() {
    if (!this.drawerState) return;
    const setErr = (msg) => {
      if (this.drawerStatus) this.drawerStatus.textContent = msg;
    };
    setErr("");
    this.drawerSaveBtn.disabled = true;

    try {
      const { mode, id } = this.drawerState;
      let resp;
      if (mode === "doc") {
        const title = (document.getElementById("kbDocTitle")?.value || "").trim();
        const content = (document.getElementById("kbDocContent")?.value || "").trim();
        if (!title || !content) throw new Error("Vui lòng nhập đầy đủ tiêu đề và nội dung.");
        resp = await fetch(id ? `/api/knowledge/documents/${encodeURIComponent(id)}` : "/api/knowledge/documents", {
          method: id ? "PUT" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title, content }),
        });
      } else if (mode === "qa") {
        const question = (document.getElementById("kbQaQuestion")?.value || "").trim();
        const answer = (document.getElementById("kbQaAnswer")?.value || "").trim();
        const similarQuestions = Array.from(document.querySelectorAll(".kb-sim-input"))
          .map((i) => i.value.trim())
          .filter(Boolean);
        if (!question || !answer) throw new Error("Vui lòng nhập câu hỏi chính và câu trả lời.");
        resp = await fetch(id ? `/api/knowledge/qas/${encodeURIComponent(id)}` : "/api/knowledge/qas", {
          method: id ? "PUT" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ question, similarQuestions, answer }),
        });
      } else if (mode === "upload") {
        const file = this.drawerState.file;
        if (!file) throw new Error("Vui lòng chọn tệp để tải lên.");
        const content = await file.text();
        resp = await fetch("/api/knowledge/import-file", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ filename: file.name, content }),
        });
      } else if (mode === "scenario") {
        const name = (document.getElementById("kbScenName")?.value || "").trim();
        const instruction = (document.getElementById("kbScenInstruction")?.value || "").trim();
        if (!name || !instruction) throw new Error("Vui lòng nhập tên chỉ dẫn và nội dung chỉ dẫn.");
        const payload = {
          name,
          enabled: Boolean(document.getElementById("kbScenEnabled")?.checked),
          triggerMode: document.getElementById("kbScenTriggerMode")?.value || "topic",
          whenToApply: (document.getElementById("kbScenWhen")?.value || "").trim(),
          examples: Array.from(document.querySelectorAll(".kb-ex-input"))
            .map((i) => i.value.trim())
            .filter(Boolean),
          instruction,
          extraContext: (document.getElementById("kbScenExtraContext")?.value || "").trim(),
          escalateToHuman: Boolean(document.getElementById("kbScenEscalate")?.checked),
        };
        resp = await fetch(id ? `/api/knowledge/scenarios/${encodeURIComponent(id)}` : "/api/knowledge/scenarios", {
          method: id ? "PUT" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
      }

      const json = await resp.json();
      if (!resp.ok) throw new Error(json.detail || "Lưu thất bại.");
      if (json.status) this.onStatusUpdated(json.status);
      await this.load(true);
      this.closeDrawer();
    } catch (err) {
      setErr(err.message || "Có lỗi xảy ra.");
      this.drawerSaveBtn.disabled = false;
    }
  }

  async _toggleScenario(scen, enabled) {
    try {
      const resp = await fetch(`/api/knowledge/scenarios/${encodeURIComponent(scen.id)}/toggle`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      const json = await resp.json();
      if (resp.ok) {
        scen.enabled = enabled;
        if (json.status) this.onStatusUpdated(json.status);
        this.renderScenarios();
      }
    } catch (err) {
      console.warn("Toggle scenario error:", err);
    }
  }

  async _deleteDocOrQa(item) {
    const ok = await this._askConfirm({
      title: "Xóa tài liệu",
      message: `Bạn có chắc chắn muốn xóa "${item.title}" khỏi kho kiến thức không? Thao tác này không thể hoàn tác.`,
      confirmLabel: "Xóa",
    });
    if (!ok) return;
    const url = item.kind === "qa"
      ? `/api/knowledge/qas/${encodeURIComponent(item.id)}`
      : `/api/knowledge/documents/${encodeURIComponent(item.id)}`;
    try {
      const resp = await fetch(url, { method: "DELETE" });
      const json = await resp.json();
      if (resp.ok) {
        this.selectedDocs.delete(`${item.kind}:${item.id}`);
        if (json.status) this.onStatusUpdated(json.status);
        await this.load(true);
      }
    } catch (err) {
      console.warn("Delete doc/qa error:", err);
    }
  }

  async _bulkDeleteDocs() {
    const items = Array.from(this.selectedDocs.values());
    if (!items.length) return;
    const ok = await this._askConfirm({
      title: `Xóa ${items.length} tài liệu đã chọn?`,
      message: `Hệ thống sẽ xóa vĩnh viễn ${items.length} tài liệu / hỏi–đáp đã chọn khỏi kho kiến thức và cập nhật lại AI ngay lập tức. Thao tác này không thể hoàn tác.`,
      confirmLabel: `Xóa ${items.length} mục`,
    });
    if (!ok) return;
    try {
      const resp = await fetch("/api/knowledge/bulk-delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "docs", items }),
      });
      const json = await resp.json();
      if (resp.ok) {
        this.selectedDocs.clear();
        if (json.status) this.onStatusUpdated(json.status);
        await this.load(true);
      }
    } catch (err) {
      console.warn("Bulk delete docs error:", err);
    }
  }

  async _deleteScenario(scen) {
    const ok = await this._askConfirm({
      title: "Xóa chỉ dẫn tình huống",
      message: `Bạn có chắc chắn muốn xóa tình huống "${scen.name}" không? Thao tác này không thể hoàn tác.`,
      confirmLabel: "Xóa",
    });
    if (!ok) return;
    try {
      const resp = await fetch(`/api/knowledge/scenarios/${encodeURIComponent(scen.id)}`, {
        method: "DELETE",
      });
      const json = await resp.json();
      if (resp.ok) {
        this.selectedScens.delete(scen.id);
        if (json.status) this.onStatusUpdated(json.status);
        await this.load(true);
      }
    } catch (err) {
      console.warn("Delete scenario error:", err);
    }
  }

  async _bulkDeleteScenarios() {
    const ids = Array.from(this.selectedScens);
    if (!ids.length) return;
    const ok = await this._askConfirm({
      title: `Xóa ${ids.length} tình huống đã chọn?`,
      message: `Hệ thống sẽ xóa vĩnh viễn ${ids.length} chỉ dẫn tình huống đã chọn khỏi kho kiến thức. Thao tác này không thể hoàn tác.`,
      confirmLabel: `Xóa ${ids.length} tình huống`,
    });
    if (!ok) return;
    try {
      const resp = await fetch("/api/knowledge/bulk-delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "scenarios", ids }),
      });
      const json = await resp.json();
      if (resp.ok) {
        this.selectedScens.clear();
        if (json.status) this.onStatusUpdated(json.status);
        await this.load(true);
      }
    } catch (err) {
      console.warn("Bulk delete scenarios error:", err);
    }
  }
}
