/**
 * Admin Portal Knowledge Base Controller (Vercel + Supabase).
 * Mirrors the Live Translator Subiz-style Knowledge Base UI with multi-branch scoping,
 * multi-select bulk delete, file import, inline toggles, and a right-docked Flow Simulator.
 */
(function () {
  function esc(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function norm(s) {
    return String(s || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/gi, "d")
      .toLowerCase();
  }

  class AdminKbController {
    constructor(ctx) {
      this.apiFetch = ctx.apiFetch;
      this.toast = ctx.toast;
      this.confirmDialog = ctx.confirmDialog;
      this.openCustomDrawer = ctx.openCustomDrawer;
      this.closeDrawer = ctx.closeDrawer;
      this.setDrawerStatus = ctx.setDrawerStatus;

      this.items = [];
      this.scenarios = [];
      this.branches = [];
      this.meta = { version: 1, lastChangeSummary: "" };
      this.subTab = "docs"; // "docs" | "scenarios"
      this.selectedDocIds = new Set();
      this.selectedScenIds = new Set();
      this.simHistory = [];
      this.simOpen = false;

      this._bind();
    }

    $(id) {
      return document.getElementById(id);
    }

    _bind() {
      // Sub-tabs
      document.querySelectorAll("[data-kb-subtab]").forEach((btn) =>
        btn.addEventListener("click", () => {
          this.subTab = btn.dataset.kbSubtab;
          document.querySelectorAll("[data-kb-subtab]").forEach((b) =>
            b.classList.toggle("active", b.dataset.kbSubtab === this.subTab)
          );
          document.querySelectorAll("[data-kb-subpane]").forEach((p) =>
            p.classList.toggle("active", p.dataset.kbSubpane === this.subTab)
          );
        })
      );

      // Search & Filters
      ["kbDocsSearch", "kbDocsTypeFilter", "kbDocsScopeFilter"].forEach((id) =>
        this.$(id)?.addEventListener("input", () => this.renderDocs())
      );
      ["kbScensSearch", "kbScensTriggerFilter", "kbScensScopeFilter"].forEach((id) =>
        this.$(id)?.addEventListener("input", () => this.renderScenarios())
      );

      // Add dropdown menu
      const addBtn = this.$("kbAddMenuBtn");
      const addMenu = this.$("kbAddMenu");
      addBtn?.addEventListener("click", (e) => {
        e.stopPropagation();
        addMenu?.classList.toggle("hidden");
      });
      document.addEventListener("click", (e) => {
        if (addMenu && !addMenu.classList.contains("hidden") && !addBtn?.contains(e.target) && !addMenu.contains(e.target)) {
          addMenu.classList.add("hidden");
        }
      });
      this.$("kbAddDocBtn")?.addEventListener("click", () => {
        addMenu?.classList.add("hidden");
        this.openDocDrawer(null);
      });
      this.$("kbAddQaBtn")?.addEventListener("click", () => {
        addMenu?.classList.add("hidden");
        this.openQaDrawer(null);
      });
      this.$("kbAddFileBtn")?.addEventListener("click", () => {
        addMenu?.classList.add("hidden");
        this.openFileDrawer();
      });
      this.$("kbAddScenBtn")?.addEventListener("click", () => this.openScenarioDrawer(null));

      // Select All & Bulk Delete
      this.$("kbDocsSelectAll")?.addEventListener("change", (e) => {
        const filtered = this._filteredDocs();
        if (e.target.checked) filtered.forEach((i) => this.selectedDocIds.add(i.id));
        else filtered.forEach((i) => this.selectedDocIds.delete(i.id));
        this.renderDocs();
      });
      this.$("kbScensSelectAll")?.addEventListener("change", (e) => {
        const filtered = this._filteredScenarios();
        if (e.target.checked) filtered.forEach((s) => this.selectedScenIds.add(s.id));
        else filtered.forEach((s) => this.selectedScenIds.delete(s.id));
        this.renderScenarios();
      });
      this.$("kbDocsBulkDeleteBtn")?.addEventListener("click", () => this.bulkDelete("documents"));
      this.$("kbDocsBulkClearBtn")?.addEventListener("click", () => {
        this.selectedDocIds.clear();
        this.renderDocs();
      });
      this.$("kbScensBulkDeleteBtn")?.addEventListener("click", () => this.bulkDelete("scenarios"));
      this.$("kbScensBulkClearBtn")?.addEventListener("click", () => {
        this.selectedScenIds.clear();
        this.renderScenarios();
      });

      // Row clicks & toggles (Docs)
      this.$("kbDocsList")?.addEventListener("change", async (e) => {
        const chk = e.target.closest("input[data-doc-select]");
        if (chk) {
          if (chk.checked) this.selectedDocIds.add(chk.dataset.docSelect);
          else this.selectedDocIds.delete(chk.dataset.docSelect);
          this.renderDocs();
          return;
        }
        const tog = e.target.closest("input[data-doc-toggle]");
        if (tog) {
          const id = tog.dataset.docToggle;
          const item = this.items.find((x) => x.id === id);
          if (!item) return;
          tog.disabled = true;
          try {
            const ep = item.kind === "qa" ? `/api/admin/kb/qas/${encodeURIComponent(id)}` : `/api/admin/kb/documents/${encodeURIComponent(id)}`;
            const { resp, data } = await this.apiFetch(ep, { method: "PUT", body: JSON.stringify({ enabled: tog.checked }) });
            if (!resp.ok) {
              tog.checked = !tog.checked;
              this.toast(data.detail || "Không thể cập nhật.", "err");
            } else {
              this.toast(`Đã cập nhật (v${data.version}) — nhân viên sẽ nhận thông báo đồng bộ.`);
              await this.load();
            }
          } finally {
            tog.disabled = false;
          }
        }
      });

      this.$("kbDocsList")?.addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-doc-act]");
        if (!btn) return;
        const item = this.items.find((x) => x.id === btn.dataset.id);
        if (!item) return;
        if (btn.dataset.docAct === "edit") {
          if (item.kind === "qa") this.openQaDrawer(item);
          else this.openDocDrawer(item);
        } else if (btn.dataset.docAct === "delete") {
          this.confirmDialog(
            "Xóa kiến thức",
            `Bạn có chắc muốn xóa "${item.title || item.question}"? Thay đổi sẽ gửi thông báo đồng bộ tới các nhân viên.`,
            "Xóa",
            async () => {
              const ep = item.kind === "qa" ? `/api/admin/kb/qas/${encodeURIComponent(item.id)}` : `/api/admin/kb/documents/${encodeURIComponent(item.id)}`;
              const { resp, data } = await this.apiFetch(ep, { method: "DELETE" });
              if (!resp.ok) this.toast(data.detail || "Không thể xóa.", "err");
              else {
                this.selectedDocIds.delete(item.id);
                this.toast(`Đã xóa (v${data.version}).`);
                await this.load();
              }
            }
          );
        }
      });

      // Row clicks & toggles (Scenarios)
      this.$("kbScensList")?.addEventListener("change", async (e) => {
        const chk = e.target.closest("input[data-scen-select]");
        if (chk) {
          if (chk.checked) this.selectedScenIds.add(chk.dataset.scenSelect);
          else this.selectedScenIds.delete(chk.dataset.scenSelect);
          this.renderScenarios();
          return;
        }
        const tog = e.target.closest("input[data-scen-toggle]");
        if (tog) {
          const id = tog.dataset.scenToggle;
          tog.disabled = true;
          try {
            const { resp, data } = await this.apiFetch(`/api/admin/kb/scenarios/${encodeURIComponent(id)}`, {
              method: "PUT",
              body: JSON.stringify({ enabled: tog.checked }),
            });
            if (!resp.ok) {
              tog.checked = !tog.checked;
              this.toast(data.detail || "Không thể cập nhật.", "err");
            } else {
              this.toast(`Đã cập nhật tình huống (v${data.version}).`);
              await this.load();
            }
          } finally {
            tog.disabled = false;
          }
        }
      });

      this.$("kbScensList")?.addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-scen-act]");
        if (!btn) return;
        const sc = this.scenarios.find((x) => x.id === btn.dataset.id);
        if (!sc) return;
        if (btn.dataset.scenAct === "edit") {
          this.openScenarioDrawer(sc);
        } else if (btn.dataset.scenAct === "delete") {
          this.confirmDialog(
            "Xóa tình huống",
            `Bạn có chắc muốn xóa tình huống "${sc.name}"?`,
            "Xóa",
            async () => {
              const { resp, data } = await this.apiFetch(`/api/admin/kb/scenarios/${encodeURIComponent(sc.id)}`, {
                method: "DELETE",
              });
              if (!resp.ok) this.toast(data.detail || "Không thể xóa.", "err");
              else {
                this.selectedScenIds.delete(sc.id);
                this.toast(`Đã xóa tình huống (v${data.version}).`);
                await this.load();
              }
            }
          );
        }
      });

      // Right-docked Flow Simulator Panel
      this.$("kbToggleSimBtn")?.addEventListener("click", () => {
        this.simOpen = !this.simOpen;
        this.$("kbWorkspaceGrid")?.classList.toggle("sim-open", this.simOpen);
        this.$("kbSimPanel")?.classList.toggle("hidden", !this.simOpen);
        this.$("kbToggleSimBtn")?.classList.toggle("active", this.simOpen);
      });
      this.$("kbSimCloseBtn")?.addEventListener("click", () => {
        this.simOpen = false;
        this.$("kbWorkspaceGrid")?.classList.remove("sim-open");
        this.$("kbSimPanel")?.classList.add("hidden");
        this.$("kbToggleSimBtn")?.classList.remove("active");
      });
      this.$("kbSimResetBtn")?.addEventListener("click", () => {
        this.simHistory = [];
        this.renderSimMessages();
      });
      this.$("kbSimForm")?.addEventListener("submit", (e) => {
        e.preventDefault();
        const q = (this.$("kbSimInput")?.value || "").trim();
        if (!q) return;
        this.$("kbSimInput").value = "";
        this.runSimQuery(q);
      });
      document.querySelectorAll("[data-kb-chip]").forEach((chip) =>
        chip.addEventListener("click", () => {
          this.runSimQuery(chip.dataset.kbChip);
        })
      );
    }

    async load() {
      const listEl = this.$("kbDocsList");
      if (listEl && !this.items.length) {
        listEl.innerHTML = `<div class="empty-state">Đang tải kho kiến thức…</div>`;
      }
      try {
        const { resp, data } = await this.apiFetch("/api/admin/kb");
        if (!resp.ok) {
          if (listEl) listEl.innerHTML = `<div class="empty-state">${esc(data.detail || "Không thể tải kho kiến thức.")}</div>`;
          return;
        }
        this.items = data.items || [];
        this.scenarios = data.scenarios || [];
        this.branches = data.branches || [];
        this.meta = data.meta || { version: 1 };

        const navBadge = this.$("navKbVersion");
        if (navBadge) navBadge.textContent = `v${this.meta.version || 1}`;
        const vChip = this.$("kbVersionChip");
        if (vChip) {
          vChip.textContent = `Phiên bản đồng bộ: v${this.meta.version || 1}`;
          vChip.title = this.meta.lastChangeSummary || "";
        }
        if (this.$("kbDocsTabCount")) this.$("kbDocsTabCount").textContent = String(this.items.length);
        if (this.$("kbScensTabCount")) this.$("kbScensTabCount").textContent = String(this.scenarios.length);

        this._syncBranchFilters();
        this.renderDocs();
        this.renderScenarios();
      } catch {
        // handled by apiFetch
      }
    }

    _syncBranchFilters() {
      const opts = `<option value="all">Tất cả phạm vi</option><option value="global">Toàn hệ thống</option>${this.branches
        .map((b) => `<option value="branch:${esc(b)}">Chi nhánh: ${esc(b)}</option>`)
        .join("")}`;
      ["kbDocsScopeFilter", "kbScensScopeFilter"].forEach((id) => {
        const el = this.$(id);
        if (!el) return;
        const prev = el.value || "all";
        el.innerHTML = opts;
        el.value = prev;
        if (!el.value) el.value = "all";
      });
      const simBranch = this.$("kbSimBranch");
      if (simBranch) {
        const prev = simBranch.value || "";
        simBranch.innerHTML = `<option value="">Toàn hệ thống</option>${this.branches
          .map((b) => `<option value="${esc(b)}">CN: ${esc(b)}</option>`)
          .join("")}`;
        simBranch.value = prev;
      }
      const dl = this.$("branchDatalist");
      if (dl) {
        dl.innerHTML = this.branches.map((b) => `<option value="${esc(b)}"></option>`).join("");
      }
    }

    _filteredDocs() {
      const q = norm(this.$("kbDocsSearch")?.value || "");
      const tf = this.$("kbDocsTypeFilter")?.value || "all";
      const sf = this.$("kbDocsScopeFilter")?.value || "all";
      return this.items.filter((i) => {
        if (tf !== "all" && i.kind !== tf) return false;
        if (sf === "global" && i.scope !== "global") return false;
        if (sf.startsWith("branch:") && !(i.scope === "branch" && i.branch === sf.slice(7))) return false;
        if (q) {
          const hay = norm(`${i.title} ${i.question} ${i.answer} ${i.content} ${i.branch}`);
          if (!hay.includes(q)) return false;
        }
        return true;
      });
    }

    _filteredScenarios() {
      const q = norm(this.$("kbScensSearch")?.value || "");
      const tf = this.$("kbScensTriggerFilter")?.value || "all";
      const sf = this.$("kbScensScopeFilter")?.value || "all";
      return this.scenarios.filter((s) => {
        if (tf !== "all" && s.triggerMode !== tf) return false;
        if (sf === "global" && s.scope !== "global") return false;
        if (sf.startsWith("branch:") && !(s.scope === "branch" && s.branch === sf.slice(7))) return false;
        if (q) {
          const hay = norm(`${s.name} ${s.whenToApply} ${s.instruction} ${s.branch}`);
          if (!hay.includes(q)) return false;
        }
        return true;
      });
    }

    renderDocs() {
      const list = this.$("kbDocsList");
      if (!list) return;
      const filtered = this._filteredDocs();
      const bulkBar = this.$("kbDocsBulkBar");
      if (bulkBar) {
        bulkBar.classList.toggle("hidden", this.selectedDocIds.size === 0);
        const cnt = this.$("kbDocsBulkCount");
        if (cnt) cnt.textContent = `Đã chọn ${this.selectedDocIds.size} mục`;
      }
      const selAll = this.$("kbDocsSelectAll");
      if (selAll) {
        selAll.checked = filtered.length > 0 && filtered.every((i) => this.selectedDocIds.has(i.id));
      }

      if (!filtered.length) {
        list.innerHTML = `<div class="empty-state">Không tìm thấy tài liệu hoặc câu hỏi nào.</div>`;
        return;
      }

      list.innerHTML = filtered
        .map((item) => {
          const isQa = item.kind === "qa";
          const title = isQa ? item.question || item.title : item.title;
          const preview = (isQa ? item.answer : item.content).replace(/\s+/g, " ").slice(0, 125);
          const scopeChip =
            item.scope === "branch" && item.branch
              ? `<span class="pill pill-branch">CN: ${esc(item.branch)}</span>`
              : `<span class="pill pill-global">Toàn hệ thống</span>`;
          const checked = this.selectedDocIds.has(item.id);
          return `
            <div class="user-row kb-docs-grid ${item.enabled ? "" : "is-locked"} ${checked ? "is-selected" : ""}">
              <div><input type="checkbox" class="kb-chk" data-doc-select="${esc(item.id)}" ${checked ? "checked" : ""} /></div>
              <div class="user-meta">
                <div class="user-name">
                  <strong>${esc(title)}</strong>
                  ${scopeChip}
                </div>
                <div class="user-email">${esc(preview)}</div>
              </div>
              <div><span class="pill ${isQa ? "pill-admin" : "pill-staff"}">${isQa ? "Hỏi–Đáp" : "Tài liệu"}</span></div>
              <div>
                <label class="switch">
                  <input type="checkbox" data-doc-toggle="${esc(item.id)}" ${item.enabled ? "checked" : ""} />
                  <span class="slider"></span>
                </label>
              </div>
              <div class="row-actions">
                <button type="button" class="row-btn" data-doc-act="edit" data-id="${esc(item.id)}" title="Chỉnh sửa">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>
                </button>
                <button type="button" class="row-btn danger" data-doc-act="delete" data-id="${esc(item.id)}" title="Xóa">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
                </button>
              </div>
            </div>
          `;
        })
        .join("");
    }

    renderScenarios() {
      const list = this.$("kbScensList");
      if (!list) return;
      const filtered = this._filteredScenarios();
      const bulkBar = this.$("kbScensBulkBar");
      if (bulkBar) {
        bulkBar.classList.toggle("hidden", this.selectedScenIds.size === 0);
        const cnt = this.$("kbScensBulkCount");
        if (cnt) cnt.textContent = `Đã chọn ${this.selectedScenIds.size} tình huống`;
      }
      const selAll = this.$("kbScensSelectAll");
      if (selAll) {
        selAll.checked = filtered.length > 0 && filtered.every((s) => this.selectedScenIds.has(s.id));
      }

      if (!filtered.length) {
        list.innerHTML = `<div class="empty-state">Không tìm thấy tình huống nào.</div>`;
        return;
      }

      list.innerHTML = filtered
        .map((sc) => {
          const isAlways = sc.triggerMode === "always";
          const sub = (sc.whenToApply || sc.instruction || "").replace(/\s+/g, " ").slice(0, 125);
          const scopeChip =
            sc.scope === "branch" && sc.branch
              ? `<span class="pill pill-branch">CN: ${esc(sc.branch)}</span>`
              : `<span class="pill pill-global">Toàn hệ thống</span>`;
          const checked = this.selectedScenIds.has(sc.id);
          return `
            <div class="user-row kb-scens-grid ${sc.enabled ? "" : "is-locked"} ${checked ? "is-selected" : ""}">
              <div><input type="checkbox" class="kb-chk" data-scen-select="${esc(sc.id)}" ${checked ? "checked" : ""} /></div>
              <div class="user-meta">
                <div class="user-name">
                  <strong>${esc(sc.name)}</strong>
                  ${scopeChip}
                </div>
                <div class="user-email">${esc(sub)}</div>
              </div>
              <div><span class="pill ${isAlways ? "pill-free" : "pill-admin"}">${isAlways ? "Luôn áp dụng" : "Theo chủ đề"}</span></div>
              <div>
                <label class="switch">
                  <input type="checkbox" data-scen-toggle="${esc(sc.id)}" ${sc.enabled ? "checked" : ""} />
                  <span class="slider"></span>
                </label>
              </div>
              <div class="row-actions">
                <button type="button" class="row-btn" data-scen-act="edit" data-id="${esc(sc.id)}" title="Chỉnh sửa">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>
                </button>
                <button type="button" class="row-btn danger" data-scen-act="delete" data-id="${esc(sc.id)}" title="Xóa">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
                </button>
              </div>
            </div>
          `;
        })
        .join("");
    }

    _scopeFieldsHtml(scope = "global", branch = "") {
      return `
        <div class="field">
          <label for="kbScopeSelect">Phạm vi áp dụng</label>
          <select id="kbScopeSelect">
            <option value="global" ${scope !== "branch" ? "selected" : ""}>Toàn hệ thống (Tất cả nhân viên &amp; chi nhánh)</option>
            <option value="branch" ${scope === "branch" ? "selected" : ""}>Riêng một Chi nhánh</option>
          </select>
        </div>
        <div class="field" id="kbBranchWrap" ${scope === "branch" ? "" : "hidden"}>
          <label for="kbBranchInput">Tên Chi nhánh áp dụng *</label>
          <input type="text" id="kbBranchInput" list="branchDatalist" value="${esc(branch)}" placeholder="VD: CN 81 Đường 3/2, CN Thủ Đức…" />
        </div>
      `;
    }

    _wireScopeToggle(container) {
      const sel = container.querySelector("#kbScopeSelect");
      const wrap = container.querySelector("#kbBranchWrap");
      sel?.addEventListener("change", () => {
        if (wrap) wrap.hidden = sel.value !== "branch";
      });
    }

    openDocDrawer(item) {
      const isEdit = Boolean(item);
      this.openCustomDrawer({
        title: isEdit ? "Chỉnh sửa tài liệu" : "Soạn tài liệu mới",
        saveLabel: isEdit ? "Lưu & Đồng bộ" : "Tạo & Đồng bộ",
        html: `
          <div class="field"><label for="kbDocTitle">Tiêu đề tài liệu *</label><input type="text" id="kbDocTitle" value="${esc(item?.title)}" placeholder="VD: Bảng giá thay pin iPhone 16 Pro Max" /></div>
          ${this._scopeFieldsHtml(item?.scope, item?.branch)}
          <div class="field"><label for="kbDocContent">Nội dung tài liệu *</label><textarea id="kbDocContent" class="bulk-textarea" rows="11" placeholder="Nhập bảng giá, quy trình, chính sách bảo hành…">${esc(item?.content)}</textarea></div>
          <label class="check-line"><input type="checkbox" id="kbDocEnabled" ${item?.enabled !== false ? "checked" : ""} /><span>Kích hoạt sử dụng ngay</span></label>
        `,
        onMount: (body) => this._wireScopeToggle(body),
        onSave: async (body) => {
          const payload = {
            title: (body.querySelector("#kbDocTitle")?.value || "").trim(),
            content: (body.querySelector("#kbDocContent")?.value || "").trim(),
            scope: body.querySelector("#kbScopeSelect")?.value || "global",
            branch: (body.querySelector("#kbBranchInput")?.value || "").trim(),
            enabled: Boolean(body.querySelector("#kbDocEnabled")?.checked),
          };
          if (!payload.title || !payload.content) return this.setDrawerStatus("Vui lòng nhập tiêu đề và nội dung.", true);
          if (payload.scope === "branch" && !payload.branch) return this.setDrawerStatus("Vui lòng nhập tên chi nhánh.", true);
          const url = isEdit ? `/api/admin/kb/documents/${encodeURIComponent(item.id)}` : "/api/admin/kb/documents";
          const { resp, data } = await this.apiFetch(url, { method: isEdit ? "PUT" : "POST", body: JSON.stringify(payload) });
          if (!resp.ok) return this.setDrawerStatus(data.detail || "Không thể lưu tài liệu.", true);
          this.toast(`Đã lưu tài liệu (v${data.version}) — đã gửi thông báo tới nhân viên.`);
          await this.load();
          this.closeDrawer();
        },
      });
    }

    openQaDrawer(item) {
      const isEdit = Boolean(item);
      const sims = (item?.similarQuestions || []).join("\n");
      this.openCustomDrawer({
        title: isEdit ? "Chỉnh sửa Hỏi–Đáp (Q&A)" : "Tạo Hỏi–Đáp mới",
        saveLabel: isEdit ? "Lưu & Đồng bộ" : "Tạo & Đồng bộ",
        html: `
          <div class="field"><label for="kbQaQuestion">Câu hỏi chính *</label><input type="text" id="kbQaQuestion" value="${esc(item?.question || item?.title)}" placeholder="VD: Thay màn hình iPhone mất bao lâu?" /></div>
          <div class="field"><label for="kbQaSimilar">Các cách hỏi tương tự (mỗi dòng 1 câu)</label><textarea id="kbQaSimilar" class="bulk-textarea" rows="3" placeholder="Thay màn có lấy liền không?&#10;Đợi thay màn hình bao nhiêu phút?">${esc(sims)}</textarea></div>
          ${this._scopeFieldsHtml(item?.scope, item?.branch)}
          <div class="field"><label for="kbQaAnswer">Câu trả lời chuẩn *</label><textarea id="kbQaAnswer" class="bulk-textarea" rows="7" placeholder="Dạ thay màn hình iPhone lấy liền trong 30–45 phút…">${esc(item?.answer)}</textarea></div>
          <label class="check-line"><input type="checkbox" id="kbQaEnabled" ${item?.enabled !== false ? "checked" : ""} /><span>Kích hoạt sử dụng ngay</span></label>
        `,
        onMount: (body) => this._wireScopeToggle(body),
        onSave: async (body) => {
          const payload = {
            question: (body.querySelector("#kbQaQuestion")?.value || "").trim(),
            similarQuestions: (body.querySelector("#kbQaSimilar")?.value || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
            answer: (body.querySelector("#kbQaAnswer")?.value || "").trim(),
            scope: body.querySelector("#kbScopeSelect")?.value || "global",
            branch: (body.querySelector("#kbBranchInput")?.value || "").trim(),
            enabled: Boolean(body.querySelector("#kbQaEnabled")?.checked),
          };
          if (!payload.question || !payload.answer) return this.setDrawerStatus("Vui lòng nhập câu hỏi và câu trả lời.", true);
          if (payload.scope === "branch" && !payload.branch) return this.setDrawerStatus("Vui lòng nhập tên chi nhánh.", true);
          const url = isEdit ? `/api/admin/kb/qas/${encodeURIComponent(item.id)}` : "/api/admin/kb/qas";
          const { resp, data } = await this.apiFetch(url, { method: isEdit ? "PUT" : "POST", body: JSON.stringify(payload) });
          if (!resp.ok) return this.setDrawerStatus(data.detail || "Không thể lưu Hỏi–Đáp.", true);
          this.toast(`Đã lưu Hỏi–Đáp (v${data.version}) — đã gửi thông báo tới nhân viên.`);
          await this.load();
          this.closeDrawer();
        },
      });
    }

    openFileDrawer() {
      let loadedText = "";
      let loadedName = "";
      this.openCustomDrawer({
        title: "Tải file tài liệu (.txt, .md, .csv)",
        saveLabel: "Nhập vào kho",
        html: `
          <div class="field">
            <label for="kbFileInput">Chọn file từ máy tính *</label>
            <input type="file" id="kbFileInput" accept=".txt,.md,.csv,.json" />
            <small style="color:var(--muted);font-size:0.76rem">File CSV có cột "Câu hỏi" &amp; "Trả lời" sẽ tự nhập thành Hỏi–Đáp; file .txt/.md sẽ nhập thành Tài liệu.</small>
          </div>
          <div class="field"><label for="kbFileTitle">Tiêu đề (tùy chọn — bỏ trống lấy theo tên file)</label><input type="text" id="kbFileTitle" placeholder="VD: Bảng giá sửa chữa Q4" /></div>
          ${this._scopeFieldsHtml("global", "")}
          <div class="drawer-status" id="kbFilePreviewNote"></div>
        `,
        onMount: (body) => {
          this._wireScopeToggle(body);
          body.querySelector("#kbFileInput")?.addEventListener("change", async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            loadedName = file.name;
            loadedText = await file.text();
            const note = body.querySelector("#kbFilePreviewNote");
            if (note) note.textContent = `Đã đọc "${file.name}" (${loadedText.length.toLocaleString()} ký tự).`;
          });
        },
        onSave: async (body) => {
          if (!loadedText.trim()) return this.setDrawerStatus("Vui lòng chọn file có nội dung.", true);
          const scope = body.querySelector("#kbScopeSelect")?.value || "global";
          const branch = (body.querySelector("#kbBranchInput")?.value || "").trim();
          if (scope === "branch" && !branch) return this.setDrawerStatus("Vui lòng nhập tên chi nhánh.", true);
          const { resp, data } = await this.apiFetch("/api/admin/kb/import-file", {
            method: "POST",
            body: JSON.stringify({
              filename: loadedName || "tai-lieu.txt",
              title: (body.querySelector("#kbFileTitle")?.value || "").trim(),
              content: loadedText,
              scope,
              branch,
            }),
          });
          if (!resp.ok) return this.setDrawerStatus(data.detail || "Không thể nhập file.", true);
          this.toast(`${data.message} (v${data.version})`);
          await this.load();
          this.closeDrawer();
        },
      });
    }

    openScenarioDrawer(sc) {
      const isEdit = Boolean(sc);
      const examplesStr = (sc?.examples || []).join("\n");
      this.openCustomDrawer({
        title: isEdit ? "Chỉnh sửa chỉ dẫn tình huống" : "Thêm chỉ dẫn tình huống",
        saveLabel: isEdit ? "Lưu & Đồng bộ" : "Tạo & Đồng bộ",
        html: `
          <label class="check-line"><input type="checkbox" id="kbScenEnabled" ${sc?.enabled !== false ? "checked" : ""} /><span>Bật chỉ dẫn tình huống này</span></label>
          <div class="field"><label for="kbScenName">Tên tình huống *</label><input type="text" id="kbScenName" value="${esc(sc?.name)}" placeholder="VD: Báo giá thay màn hình / Gửi xe chi nhánh" /></div>
          ${this._scopeFieldsHtml(sc?.scope, sc?.branch)}
          <div class="field">
            <label for="kbScenTrigger">Cách kích hoạt</label>
            <select id="kbScenTrigger">
              <option value="topic" ${sc?.triggerMode !== "always" ? "selected" : ""}>Theo chủ đề (áp dụng khi khách hỏi đúng tình huống)</option>
              <option value="always" ${sc?.triggerMode === "always" ? "selected" : ""}>Luôn áp dụng (quy tắc cốt lõi cho mọi câu trả lời)</option>
            </select>
          </div>
          <div class="field"><label for="kbScenWhen">Khi nào áp dụng</label><textarea id="kbScenWhen" class="bulk-textarea" rows="3" placeholder="Mô tả ngữ cảnh khách hỏi để AI nhận diện tình huống này…">${esc(sc?.whenToApply)}</textarea></div>
          <div class="field"><label for="kbScenExamples">Câu ví dụ của khách (mỗi dòng 1 câu)</label><textarea id="kbScenExamples" class="bulk-textarea" rows="3" placeholder="Thay màn hình iPhone 15 giá bao nhiêu?">${esc(examplesStr)}</textarea></div>
          <div class="field"><label for="kbScenInstr">Bot cần làm gì (Chỉ dẫn trả lời) *</label><textarea id="kbScenInstr" class="bulk-textarea" rows="8" placeholder="Hướng dẫn chi tiết cách AI trả lời khách trong tình huống này…">${esc(sc?.instruction)}</textarea></div>
          <label class="check-line"><input type="checkbox" id="kbScenEscalate" ${sc?.escalateToHuman ? "checked" : ""} /><span>Đánh dấu cần chuyển nhân viên thật hỗ trợ</span></label>
        `,
        onMount: (body) => this._wireScopeToggle(body),
        onSave: async (body) => {
          const payload = {
            name: (body.querySelector("#kbScenName")?.value || "").trim(),
            triggerMode: body.querySelector("#kbScenTrigger")?.value || "topic",
            whenToApply: (body.querySelector("#kbScenWhen")?.value || "").trim(),
            examples: (body.querySelector("#kbScenExamples")?.value || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
            instruction: (body.querySelector("#kbScenInstr")?.value || "").trim(),
            escalateToHuman: Boolean(body.querySelector("#kbScenEscalate")?.checked),
            enabled: Boolean(body.querySelector("#kbScenEnabled")?.checked),
            scope: body.querySelector("#kbScopeSelect")?.value || "global",
            branch: (body.querySelector("#kbBranchInput")?.value || "").trim(),
          };
          if (!payload.name || !payload.instruction) return this.setDrawerStatus("Vui lòng nhập tên tình huống và chỉ dẫn.", true);
          if (payload.scope === "branch" && !payload.branch) return this.setDrawerStatus("Vui lòng nhập tên chi nhánh.", true);
          const url = isEdit ? `/api/admin/kb/scenarios/${encodeURIComponent(sc.id)}` : "/api/admin/kb/scenarios";
          const { resp, data } = await this.apiFetch(url, { method: isEdit ? "PUT" : "POST", body: JSON.stringify(payload) });
          if (!resp.ok) return this.setDrawerStatus(data.detail || "Không thể lưu tình huống.", true);
          this.toast(`Đã lưu tình huống (v${data.version}) — đã gửi thông báo tới nhân viên.`);
          await this.load();
          this.closeDrawer();
        },
      });
    }

    bulkDelete(kind) {
      const set = kind === "scenarios" ? this.selectedScenIds : this.selectedDocIds;
      const ids = Array.from(set);
      if (!ids.length) return;
      this.confirmDialog(
        `Xóa ${ids.length} mục đã chọn`,
        `Bạn có chắc muốn xóa vĩnh viễn ${ids.length} ${kind === "scenarios" ? "tình huống" : "tài liệu / Hỏi–Đáp"} đã chọn?`,
        `Xóa ${ids.length} mục`,
        async () => {
          const { resp, data } = await this.apiFetch("/api/admin/kb/bulk-delete", {
            method: "POST",
            body: JSON.stringify({ kind, ids }),
          });
          if (!resp.ok) this.toast(data.detail || "Không thể xóa hàng loạt.", "err");
          else {
            set.clear();
            this.toast(`Đã xóa ${data.deletedCount} mục (v${data.version}).`);
            await this.load();
          }
        }
      );
    }

    renderSimMessages() {
      const box = this.$("kbSimMessages");
      if (!box) return;
      if (!this.simHistory.length) {
        box.innerHTML = `<div class="sim-empty">Nhập câu hỏi như khách hàng để xem tình huống khớp và câu trả lời thực tế của AI.</div>`;
        return;
      }
      box.innerHTML = this.simHistory
        .map((m) => {
          if (m.role === "user") {
            return `<div class="sim-msg is-user"><div class="sim-bubble">${esc(m.text)}</div></div>`;
          }
          const tags = [
            ...(m.sources?.scenarios || []).map((s) => `<span class="pill pill-admin">${esc(s.name)}</span>`),
            ...(m.sources?.docs || []).slice(0, 2).map((d) => `<span class="pill pill-staff">${esc(d.title.slice(0, 34))}</span>`),
          ].join("");
          return `
            <div class="sim-msg is-bot">
              <div class="sim-bubble">
                ${m.loading ? `<span style="color:var(--muted)">Đang tra cứu kho kiến thức &amp; suy luận…</span>` : `
                  <div>${esc(m.text)}</div>
                  ${m.guestText && m.guestText !== m.text ? `<div class="sim-guest-sub">${esc(m.guestText)}</div>` : ""}
                  ${tags ? `<div class="sim-tags">${tags}</div>` : ""}
                `}
              </div>
            </div>
          `;
        })
        .join("");
      box.scrollTop = box.scrollHeight;
    }

    async runSimQuery(query) {
      const prior = this.simHistory.filter((m) => !m.loading).map((m) => ({ role: m.role, text: m.text }));
      this.simHistory.push({ role: "user", text: query });
      this.simHistory.push({ role: "bot", loading: true, text: "" });
      this.renderSimMessages();

      try {
        const { resp, data } = await this.apiFetch("/api/admin/kb/test", {
          method: "POST",
          body: JSON.stringify({
            query,
            branch: this.$("kbSimBranch")?.value || "",
            guestLang: this.$("kbSimLang")?.value || "Vietnamese",
            history: prior,
          }),
        });
        this.simHistory.pop();
        if (!resp.ok) {
          this.simHistory.push({ role: "bot", text: data.detail || "Không thể thử nghiệm lúc này.", sources: data.sources });
        } else {
          this.simHistory.push({
            role: "bot",
            text: data.replyVi,
            guestText: data.replyGuest,
            sources: data.sources,
          });
        }
        this.renderSimMessages();
      } catch {
        this.simHistory.pop();
        this.renderSimMessages();
      }
    }
  }

  window.AdminKbController = AdminKbController;
})();
