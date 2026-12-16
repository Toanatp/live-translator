(function () {
  const SESSION_KEY = "lt_admin_portal_session_v1";
  const THEME_KEY = "lt_admin_portal_theme_v1";

  let session = null;
  let currentUser = null;
  let supabaseClient = null;
  let activeTab = "users";

  let users = [];
  let userStats = { total: 0, active: 0, locked: 0, admins: 0, staff: 0 };

  let keys = [];
  let keyStats = { total: 0, healthy: 0, cooldown: 0, error: 0, requestsToday: 0, tokensToday: 0 };
  let poolSettings = { allocationStrategy: "failover", rpmCooldownSeconds: 90, dailyResetHourVn: 15 };

  let drawerMode = null; // "create-user" | "edit-user" | "reset-user" | "create-key" | "edit-key" | "bulk-keys" | "custom"
  let editingTarget = null;
  let customDrawerSave = null;
  let kbController = null;

  const $ = (id) => document.getElementById(id);

  function loadSession() {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed && parsed.accessToken ? parsed : null;
    } catch {
      return null;
    }
  }

  function saveSession(next) {
    session = next;
    if (!next || !next.accessToken) localStorage.removeItem(SESSION_KEY);
    else localStorage.setItem(SESSION_KEY, JSON.stringify(next));
  }

  function toast(msg, type = "ok") {
    const stack = $("toastStack");
    if (!stack) return;
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = msg;
    stack.appendChild(el);
    setTimeout(() => el.remove(), 3800);
  }

  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatDate(iso) {
    if (!iso) return "Chưa có";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "Chưa có";
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function formatRemaining(iso) {
    if (!iso) return "";
    const diffSec = Math.max(0, Math.round((new Date(iso).getTime() - Date.now()) / 1000));
    if (diffSec < 60) return `${diffSec}s`;
    if (diffSec < 3600) return `${Math.ceil(diffSec / 60)}p`;
    return `${Math.ceil(diffSec / 3600)}h`;
  }

  function initials(name, email) {
    const src = String(name || email || "A").trim();
    const parts = src.split(/\s+/).filter(Boolean);
    return parts.length >= 2
      ? (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
      : src.slice(0, 2).toUpperCase();
  }

  function genPassword(len = 12) {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$";
    const buf = new Uint32Array(len);
    crypto.getRandomValues(buf);
    return Array.from(buf, (v) => chars[v % chars.length]).join("");
  }

  function setAlert(msg, type = "error") {
    const box = $("authAlert");
    const txt = $("authAlertText");
    if (!box || !txt) return;
    if (!msg) {
      box.classList.add("hidden");
      txt.textContent = "";
      return;
    }
    box.dataset.type = type;
    txt.textContent = msg;
    box.classList.remove("hidden");
  }

  function showPane(name) {
    $("authChecking").classList.toggle("hidden", name !== "checking");
    $("loginPane").classList.toggle("hidden", name !== "login");
    $("forgotPane").classList.toggle("hidden", name !== "forgot");
    $("recoveryPane").classList.toggle("hidden", name !== "recovery");
  }

  function showAuth(msg = "", type = "error") {
    $("dashboard").classList.add("hidden");
    $("authScreen").classList.remove("hidden");
    showPane("login");
    setAlert(msg, type);
  }

  function switchTab(tabName) {
    activeTab = tabName;
    document.querySelectorAll(".nav-item[data-tab]").forEach((b) =>
      b.classList.toggle("active", b.dataset.tab === tabName)
    );
    document.querySelectorAll(".tab-pane[data-pane]").forEach((p) =>
      p.classList.toggle("active", p.dataset.pane === tabName)
    );
    if (tabName === "users") loadUsers();
    else if (tabName === "keys") loadKeys();
    else if (tabName === "kb" && kbController) kbController.load();
  }

  function showDashboard() {
    $("authScreen").classList.add("hidden");
    $("dashboard").classList.remove("hidden");
    $("adminMeBadge").textContent = `${currentUser.fullName || currentUser.email}`;
    loadUsers();
    loadKeys();
    if (kbController) kbController.load();
  }

  async function apiFetch(url, init = {}) {
    const headers = new Headers(init.headers || {});
    if (session?.accessToken) headers.set("Authorization", `Bearer ${session.accessToken}`);
    if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    const resp = await fetch(url, { ...init, headers });
    const data = await resp.json().catch(() => ({}));
    if (resp.status === 401) {
      saveSession(null);
      currentUser = null;
      showAuth(data.detail || "Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.");
      throw new Error(data.detail || "Unauthorized");
    }
    return { resp, data };
  }

  function cleanUrl() {
    const u = new URL(window.location.href);
    ["code", "error", "error_code", "error_description", "access_token", "refresh_token", "type"].forEach((k) =>
      u.searchParams.delete(k)
    );
    if (u.hash && /(access_token|error|type=recovery)=/i.test(u.hash)) u.hash = "";
    window.history.replaceState({}, document.title, u.pathname + u.search);
  }

  async function verifySession({ accessToken, refreshToken = "", touchLogin = false, isRecovery = false }) {
    const resp = await fetch("/api/auth/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accessToken, refreshToken, touchLogin }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) {
      saveSession(null);
      currentUser = null;
      try { await supabaseClient?.auth?.signOut(); } catch {}
      showAuth(data.detail || "Tài khoản không có quyền Quản trị viên.");
      return false;
    }
    saveSession({
      accessToken: data.accessToken || accessToken,
      refreshToken: data.refreshToken || refreshToken,
      expiresAt: data.expiresAt || null,
      user: data.user,
    });
    currentUser = data.user;
    if (isRecovery) {
      $("dashboard").classList.add("hidden");
      $("authScreen").classList.remove("hidden");
      showPane("recovery");
      setAlert("Xác thực thành công. Vui lòng đặt mật khẩu mới.", "info");
      return true;
    }
    showDashboard();
    return true;
  }

  async function handleOAuthReturn() {
    const u = new URL(window.location.href);
    const hash = new URLSearchParams((u.hash || "").replace(/^#/, ""));
    const get = (k) => u.searchParams.get(k) || hash.get(k) || "";
    const code = get("code");
    const accessToken = get("access_token");
    const refreshToken = get("refresh_token");
    const type = get("type");
    const error = get("error") || get("error_code");
    const errDesc = get("error_description");
    if (!code && !accessToken && !error) return false;
    cleanUrl();

    if (error) {
      const low = `${error} ${errDesc}`.toLowerCase();
      const msg =
        low.includes("signup") || low.includes("access_denied")
          ? "Tài khoản Google này chưa được cấp quyền truy cập Quản trị viên."
          : errDesc || "Đăng nhập Google không thành công.";
      showAuth(msg, "error");
      return true;
    }

    showPane("checking");
    const isRecovery = type === "recovery";
    if (code && supabaseClient) {
      const { data, error: exErr } = await supabaseClient.auth.exchangeCodeForSession(code);
      if (exErr || !data?.session?.access_token) {
        showAuth(exErr?.message || "Không thể hoàn tất đăng nhập Google.");
        return true;
      }
      await verifySession({
        accessToken: data.session.access_token,
        refreshToken: data.session.refresh_token || "",
        touchLogin: true,
        isRecovery,
      });
      return true;
    }
    if (accessToken) {
      await verifySession({ accessToken, refreshToken, touchLogin: true, isRecovery });
      return true;
    }
    return false;
  }

  // ==================== TAB 1: USERS ====================
  async function loadUsers() {
    $("usersList").innerHTML = `<div class="empty-state">Đang tải danh sách người dùng…</div>`;
    try {
      const { resp, data } = await apiFetch("/api/admin/users");
      if (!resp.ok) {
        $("usersList").innerHTML = `<div class="empty-state">${escapeHtml(data.detail || "Không thể tải danh sách.")}</div>`;
        return;
      }
      users = data.users || [];
      userStats = data.stats || userStats;
      $("navUsersCount").textContent = String(userStats.total || 0);
      renderUsers();
    } catch {}
  }

  const PLAT_LABELS = { web: "Web", desktop: "Desktop", mobile: "Mobile" };

  function renderUsers() {
    $("statsGrid").innerHTML = `
      <div class="stat-card"><span>Tổng tài khoản</span><strong>${userStats.total}</strong></div>
      <div class="stat-card ok"><span>Đang cấp quyền</span><strong>${userStats.active}</strong></div>
      <div class="stat-card warn"><span>Đã khóa</span><strong>${userStats.locked}</strong></div>
      <div class="stat-card accent"><span>Quản trị viên</span><strong>${userStats.admins}</strong></div>
    `;

    const q = ($("searchInput").value || "").trim().toLowerCase();
    const roleF = $("roleFilter").value;
    const statusF = $("statusFilter").value;
    const filtered = users.filter((u) => {
      if (roleF !== "all" && u.role !== roleF) return false;
      if (statusF === "active" && !u.isActive) return false;
      if (statusF === "locked" && u.isActive) return false;
      if (q && !`${u.email} ${u.fullName} ${u.notes}`.toLowerCase().includes(q)) return false;
      return true;
    });

    if (!filtered.length) {
      $("usersList").innerHTML = `<div class="empty-state">Không có người dùng nào phù hợp.</div>`;
      return;
    }

    const meId = currentUser?.id || "";
    $("usersList").innerHTML = filtered
      .map((u) => {
        const isSelf = u.id === meId;
        return `
          <div class="user-row ${u.isActive ? "" : "is-locked"}">
            <div class="user-ident">
              <div class="avatar ${u.role === "admin" ? "is-admin" : ""}">${escapeHtml(initials(u.fullName, u.email))}</div>
              <div class="user-meta">
                <div class="user-name">
                  <strong>${escapeHtml(u.fullName || u.email.split("@")[0])}</strong>
                  <span class="pill ${u.role === "admin" ? "pill-admin" : "pill-staff"}">${u.role === "admin" ? "Admin" : "Nhân viên"}</span>
                  ${u.branch ? `<span class="pill pill-branch">CN: ${escapeHtml(u.branch)}</span>` : ""}
                  ${isSelf ? `<span class="pill pill-me">Bạn</span>` : ""}
                </div>
                <div class="user-email">${escapeHtml(u.email)}</div>
                ${u.notes ? `<div class="user-note">${escapeHtml(u.notes)}</div>` : ""}
              </div>
            </div>
            <div class="plats">${(u.allowedPlatforms || ["web", "desktop", "mobile"])
              .map((p) => `<span class="plat-chip">${escapeHtml(PLAT_LABELS[p] || p)}</span>`)
              .join("")}</div>
            <div class="login-time">${escapeHtml(formatDate(u.lastLoginAt))}</div>
            <div>
              <label class="switch" title="${isSelf ? "Không thể tự khóa" : u.isActive ? "Đang cấp quyền" : "Đã khóa"}">
                <input type="checkbox" data-user-toggle="${escapeHtml(u.id)}" ${u.isActive ? "checked" : ""} ${isSelf ? "disabled" : ""} />
                <span class="slider"></span>
              </label>
            </div>
            <div class="row-actions">
              <button type="button" class="row-btn" data-user-act="edit" data-id="${escapeHtml(u.id)}" title="Chỉnh sửa">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>
              </button>
              <button type="button" class="row-btn" data-user-act="reset" data-id="${escapeHtml(u.id)}" title="Đặt lại mật khẩu">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/></svg>
              </button>
              <button type="button" class="row-btn danger" data-user-act="delete" data-id="${escapeHtml(u.id)}" title="Xóa" ${isSelf ? "disabled" : ""}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
              </button>
            </div>
          </div>
        `;
      })
      .join("");
  }

  // ==================== TAB 2: API KEY POOL ====================
  async function loadKeys() {
    $("keysList").innerHTML = `<div class="empty-state">Đang tải kho API Key…</div>`;
    try {
      const { resp, data } = await apiFetch("/api/admin/keys");
      if (!resp.ok) {
        $("keysList").innerHTML = `<div class="empty-state">${escapeHtml(data.detail || "Không thể tải kho API Key.")}</div>`;
        return;
      }
      keys = data.keys || [];
      keyStats = data.stats || keyStats;
      poolSettings = data.settings || poolSettings;
      $("navKeysBadge").textContent = `${keyStats.healthy || 0}/${keyStats.total || 0}`;
      $("poolStrategySelect").value = poolSettings.allocationStrategy || "failover";
      $("poolConfigMeta").textContent = `Tự hồi phục RPM sau ${poolSettings.rpmCooldownSeconds || 90}s · Reset quota ngày lúc ${String(
        poolSettings.dailyResetHourVn || 15
      ).padStart(2, "0")}:05 giờ VN`;
      renderKeys();
    } catch {}
  }

  const CHANNEL_LABELS = { live: "Live", text: "Text/KB", tts: "TTS" };

  function renderModelChip(ch, state) {
    const st = state?.status || "healthy";
    let cls = "";
    let extra = "";
    if (st === "cooldown") {
      cls = "is-cooldown";
      extra = state.cooldownUntil ? ` (${formatRemaining(state.cooldownUntil)})` : " (Chờ)";
    } else if (st === "exhausted_daily") {
      cls = "is-exhausted";
      extra = " (Hết ngày)";
    } else if (st === "error") {
      cls = "is-error";
      extra = " (Lỗi)";
    }
    const title = state?.lastError ? `${CHANNEL_LABELS[ch]}: ${state.lastError}` : `${CHANNEL_LABELS[ch]}: Sẵn sàng`;
    return `<span class="model-chip ${cls}" title="${escapeHtml(title)}"><span class="dot"></span>${escapeHtml(
      CHANNEL_LABELS[ch] + extra
    )}</span>`;
  }

  function renderKeys() {
    $("keysStatsGrid").innerHTML = `
      <div class="stat-card"><span>Tổng API Key</span><strong>${keyStats.total}</strong></div>
      <div class="stat-card ok"><span>Đang sẵn sàng</span><strong>${keyStats.healthy}</strong></div>
      <div class="stat-card warn"><span>Cooldown / Hết ngày</span><strong>${keyStats.cooldown}</strong></div>
      <div class="stat-card accent"><span>Lượt dùng hôm nay</span><strong>${keyStats.requestsToday}</strong></div>
    `;

    if (!keys.length) {
      $("keysList").innerHTML = `<div class="empty-state">Chưa có API Key nào trong kho. Bấm <strong>+ Thêm API Key</strong> để bắt đầu.</div>`;
      return;
    }

    $("keysList").innerHTML = keys
      .map((k) => {
        const prioLabel = k.priority <= 5 ? `#${k.priority} Chính` : `#${k.priority} Dự phòng`;
        const chips = ["live", "text", "tts"]
          .map((ch) => renderModelChip(ch, k.modelStates?.[ch]))
          .join("");
        return `
          <div class="user-row keys-grid ${k.isEnabled ? "" : "is-locked"}">
            <div class="user-meta">
              <div class="user-name">
                <strong>${escapeHtml(k.label)}</strong>
                <span class="pill ${k.tier === "paid" ? "pill-paid" : "pill-free"}">${k.tier === "paid" ? "Paid" : "Free"}</span>
                <span class="pill pill-prio">${escapeHtml(prioLabel)}</span>
              </div>
              <div class="key-masked">${escapeHtml(k.keyMasked)}</div>
              ${k.notes ? `<div class="user-note">${escapeHtml(k.notes)}</div>` : ""}
              ${k.lastError ? `<div class="key-err-note">${escapeHtml(k.lastError)}</div>` : ""}
            </div>
            <div class="model-chips">${chips}</div>
            <div class="key-usage">
              <strong>${k.requestsToday} lượt</strong>
              <small>Test: ${escapeHtml(formatDate(k.lastCheckedAt))}</small>
            </div>
            <div>
              <label class="switch" title="${k.isEnabled ? "Đang bật" : "Đang tắt"}">
                <input type="checkbox" data-key-toggle="${escapeHtml(k.id)}" ${k.isEnabled ? "checked" : ""} />
                <span class="slider"></span>
              </label>
            </div>
            <div class="row-actions">
              <button type="button" class="row-btn" data-key-act="probe" data-id="${escapeHtml(k.id)}" title="Kiểm tra kết nối &amp; mở lại ngay">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>
              </button>
              <button type="button" class="row-btn" data-key-act="edit" data-id="${escapeHtml(k.id)}" title="Chỉnh sửa">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>
              </button>
              <button type="button" class="row-btn danger" data-key-act="delete" data-id="${escapeHtml(k.id)}" title="Xóa API Key">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
              </button>
            </div>
          </div>
        `;
      })
      .join("");
  }

  // ==================== SHARED DRAWER ====================
  function setDrawerStatus(msg, isErr = false) {
    const el = $("drawerStatus");
    el.textContent = msg || "";
    el.className = "drawer-status" + (isErr ? " err" : msg ? " ok" : "");
  }

  function closeDrawer() {
    $("drawerBackdrop").classList.add("hidden");
    drawerMode = null;
    editingTarget = null;
    customDrawerSave = null;
    setDrawerStatus("");
  }

  function openCustomDrawer({ title, saveLabel = "Lưu", html, onMount, onSave }) {
    drawerMode = "custom";
    editingTarget = null;
    customDrawerSave = onSave;
    $("drawerTitle").textContent = title || "Chỉnh sửa";
    $("drawerSave").textContent = saveLabel;
    setDrawerStatus("");
    $("drawerBody").innerHTML = html || "";
    if (typeof onMount === "function") onMount($("drawerBody"));
    $("drawerBackdrop").classList.remove("hidden");
  }

  function openCreateUserDrawer() {
    drawerMode = "create-user";
    editingTarget = null;
    $("drawerTitle").textContent = "Thêm & cấp quyền tài khoản";
    $("drawerSave").textContent = "Tạo tài khoản";
    setDrawerStatus("");
    $("drawerBody").innerHTML = `
      <div class="field"><label for="fEmail">Email đăng nhập *</label><input type="email" id="fEmail" placeholder="nhanvien@baohanhone.com" /></div>
      <div class="field"><label for="fName">Họ và tên</label><input type="text" id="fName" placeholder="VD: Nguyễn Văn A" /></div>
      <label class="check-line"><input type="checkbox" id="fGoogleOnly" /><span>Chỉ đăng nhập bằng Google (không cần đặt mật khẩu ngay)</span></label>
      <div class="field" id="fPwWrap">
        <label for="fPassword">Mật khẩu khởi tạo * (tối thiểu 6 ký tự)</label>
        <div class="pw-gen-row">
          <input type="text" id="fPassword" placeholder="Nhập mật khẩu hoặc bấm Tạo nhanh" />
          <button type="button" class="btn-ghost-sm" id="fGenPw">Tạo nhanh</button>
        </div>
      </div>
      <div class="field">
        <label for="fRole">Vai trò</label>
        <select id="fRole">
          <option value="staff">Nhân viên (Chỉ dùng app Live Translator)</option>
          <option value="admin">Quản trị viên (Toàn quyền + vào trang Admin)</option>
        </select>
      </div>
      <div class="field">
        <label>Nền tảng cho phép</label>
        <div class="plat-checks">
          <label><input type="checkbox" name="fPlat" value="web" checked /> Web</label>
          <label><input type="checkbox" name="fPlat" value="desktop" checked /> Desktop</label>
          <label><input type="checkbox" name="fPlat" value="mobile" checked /> Mobile</label>
        </div>
      </div>
      <div class="field"><label for="fBranch">Chi nhánh (đồng bộ kiến thức riêng chi nhánh)</label><input type="text" id="fBranch" list="branchDatalist" placeholder="VD: CN 81 Đường 3/2, CN Thủ Đức…" /></div>
      <label class="check-line"><input type="checkbox" id="fCanCustomKb" checked /><span>Cho phép nhân viên tự thêm kiến thức cá nhân trên app</span></label>
      <label class="check-line"><input type="checkbox" id="fActive" checked /><span>Cấp quyền truy cập app ngay</span></label>
      <div class="field"><label for="fNotes">Ghi chú (vị trí / ca trực)</label><input type="text" id="fNotes" placeholder="VD: Quầy tiếp nhận ca sáng" /></div>
    `;
    $("fGoogleOnly").addEventListener("change", (e) => { $("fPwWrap").hidden = e.target.checked; });
    $("fGenPw").addEventListener("click", () => { $("fPassword").value = genPassword(10); });
    $("drawerBackdrop").classList.remove("hidden");
    setTimeout(() => $("fEmail").focus(), 40);
  }

  function openEditUserDrawer(u) {
    drawerMode = "edit-user";
    editingTarget = u;
    const isSelf = u.id === currentUser?.id;
    const plats = new Set(u.allowedPlatforms || ["web", "desktop", "mobile"]);
    $("drawerTitle").textContent = "Chỉnh sửa tài khoản";
    $("drawerSave").textContent = "Lưu thay đổi";
    setDrawerStatus("");
    $("drawerBody").innerHTML = `
      <div class="field"><label>Email</label><input type="email" value="${escapeHtml(u.email)}" disabled /></div>
      <div class="field"><label for="fName">Họ và tên</label><input type="text" id="fName" value="${escapeHtml(u.fullName)}" /></div>
      <div class="field">
        <label for="fRole">Vai trò</label>
        <select id="fRole" ${isSelf ? "disabled" : ""}>
          <option value="staff" ${u.role === "staff" ? "selected" : ""}>Nhân viên</option>
          <option value="admin" ${u.role === "admin" ? "selected" : ""}>Quản trị viên</option>
        </select>
      </div>
      <div class="field">
        <label>Nền tảng cho phép</label>
        <div class="plat-checks">
          <label><input type="checkbox" name="fPlat" value="web" ${plats.has("web") ? "checked" : ""} /> Web</label>
          <label><input type="checkbox" name="fPlat" value="desktop" ${plats.has("desktop") ? "checked" : ""} /> Desktop</label>
          <label><input type="checkbox" name="fPlat" value="mobile" ${plats.has("mobile") ? "checked" : ""} /> Mobile</label>
        </div>
      </div>
      <div class="field"><label for="fBranch">Chi nhánh</label><input type="text" id="fBranch" list="branchDatalist" value="${escapeHtml(u.branch || "")}" placeholder="VD: CN 81 Đường 3/2" /></div>
      <label class="check-line"><input type="checkbox" id="fCanCustomKb" ${u.canCustomKb !== false ? "checked" : ""} /><span>Cho phép tự thêm kiến thức cá nhân trên app</span></label>
      <label class="check-line"><input type="checkbox" id="fActive" ${u.isActive ? "checked" : ""} ${isSelf ? "disabled" : ""} /><span>Cho phép truy cập ứng dụng</span></label>
      <div class="field"><label for="fNotes">Ghi chú</label><input type="text" id="fNotes" value="${escapeHtml(u.notes)}" /></div>
    `;
    $("drawerBackdrop").classList.remove("hidden");
  }

  function openResetUserDrawer(u) {
    drawerMode = "reset-user";
    editingTarget = u;
    $("drawerTitle").textContent = "Đặt lại mật khẩu";
    $("drawerSave").textContent = "Thực hiện";
    setDrawerStatus("");
    $("drawerBody").innerHTML = `
      <div class="reset-banner">Tài khoản: <strong>${escapeHtml(u.email)}</strong></div>
      <label class="radio-card">
        <input type="radio" name="rMode" value="direct" checked />
        <div><strong>Đặt mật khẩu mới trực tiếp</strong><small>Áp dụng ngay, nhân viên đăng nhập được tức thì</small></div>
      </label>
      <label class="radio-card">
        <input type="radio" name="rMode" value="email" />
        <div><strong>Gửi email &amp; tạo liên kết khôi phục</strong><small>Gửi mail qua Supabase và xuất link khôi phục 1 lần</small></div>
      </label>
      <div class="field" id="rDirectWrap">
        <label for="rNewPw">Mật khẩu mới * (tối thiểu 6 ký tự)</label>
        <div class="pw-gen-row">
          <input type="text" id="rNewPw" placeholder="Nhập mật khẩu mới…" />
          <button type="button" class="btn-ghost-sm" id="rGenPw">Tạo nhanh</button>
        </div>
      </div>
      <div class="recovery-box hidden" id="rLinkBox"></div>
    `;
    $("drawerBody").querySelectorAll('input[name="rMode"]').forEach((r) =>
      r.addEventListener("change", () => {
        const isDirect = $("drawerBody").querySelector('input[name="rMode"]:checked').value === "direct";
        $("rDirectWrap").hidden = !isDirect;
      })
    );
    $("rGenPw").addEventListener("click", () => { $("rNewPw").value = genPassword(10); });
    $("drawerBackdrop").classList.remove("hidden");
    setTimeout(() => $("rNewPw").focus(), 40);
  }

  function parseBulkKeysText(rawText, prefix = "Key Dự phòng") {
    const lines = String(rawText || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
    const items = [];
    lines.forEach((line, idx) => {
      let label = "";
      let apiKey = line;
      if (line.includes("|")) {
        const [l, ...rest] = line.split("|");
        label = l.trim();
        apiKey = rest.join("|").trim();
      } else if (line.includes(",")) {
        const [l, ...rest] = line.split(",");
        if (rest.join(",").trim().length >= 20) {
          label = l.trim();
          apiKey = rest.join(",").trim();
        }
      }
      if (apiKey.length >= 20) {
        items.push({
          label: label || `${prefix} #${idx + 1}`,
          apiKey,
        });
      }
    });
    return items;
  }

  function openBulkKeysDrawer() {
    drawerMode = "bulk-keys";
    editingTarget = null;
    $("drawerTitle").textContent = "Nhập nhiều Gemini API Key";
    $("drawerSave").textContent = "Nhập danh sách Key";
    setDrawerStatus("");
    const nextPrio = keys.length ? Math.max(...keys.map((k) => k.priority || 10)) + 1 : 1;
    $("drawerBody").innerHTML = `
      <div class="field">
        <div class="field-row">
          <label for="bkTextarea">Danh sách API Key (mỗi dòng 1 key) *</label>
          <span class="pill pill-paid" id="bkCountPill">0 key hợp lệ</span>
        </div>
        <textarea id="bkTextarea" class="bulk-textarea" rows="7" placeholder="Dán mỗi dòng 1 API Key, hoặc theo dạng Tên | API Key:&#10;AIzaSyDxxxxxxxxxxxx...&#10;Key Quầy 2 | AIzaSyDyyyyyyyyyyyy...&#10;Key Dự phòng 3 | AQ.Ab8zzzzzzzz..."></textarea>
        <small style="color:var(--muted);font-size:0.76rem">Hỗ trợ dán tối đa 50 key cùng lúc. Hệ thống tự lọc trùng lặp và mã hóa AES-256-GCM.</small>
      </div>
      <div class="field">
        <label for="bkPrefix">Tiền tố tên mặc định (cho các dòng không đặt tên)</label>
        <input type="text" id="bkPrefix" value="Key Dự phòng" />
      </div>
      <div class="field">
        <label for="bkTier">Gói cước áp dụng</label>
        <select id="bkTier">
          <option value="paid">Paid (Pay-as-you-go — Khuyên dùng)</option>
          <option value="free">Free Tier (Dự phòng phụ)</option>
        </select>
      </div>
      <div class="field">
        <label for="bkStartPrio">Thứ hạng ưu tiên bắt đầu (tự tăng dần +1)</label>
        <input type="text" id="bkStartPrio" value="${nextPrio}" />
      </div>
      <label class="check-line"><input type="checkbox" id="bkProbe" checked /><span>Kiểm tra kết nối từng key với Google Gemini ngay khi nhập</span></label>
      <div class="field"><label for="bkNotes">Ghi chú chung (tùy chọn)</label><input type="text" id="bkNotes" placeholder="VD: Đợt cấp key tháng 12" /></div>
    `;
    const ta = $("bkTextarea");
    const updateCount = () => {
      const parsed = parseBulkKeysText(ta.value, ($("bkPrefix").value || "Key Dự phòng").trim());
      $("bkCountPill").textContent = `${parsed.length} key hợp lệ`;
    };
    ta.addEventListener("input", updateCount);
    $("drawerBackdrop").classList.remove("hidden");
    setTimeout(() => ta.focus(), 40);
  }

  function openCreateKeyDrawer() {
    drawerMode = "create-key";
    editingTarget = null;
    $("drawerTitle").textContent = "Thêm Gemini API Key";
    $("drawerSave").textContent = "Lưu & Kiểm tra";
    setDrawerStatus("");
    $("drawerBody").innerHTML = `
      <div class="field"><label for="kLabel">Tên gợi nhớ *</label><input type="text" id="kLabel" placeholder="VD: Key Chính 1 - Paid Billing" /></div>
      <div class="field">
        <label for="kApiKey">Gemini API Key *</label>
        <input type="password" id="kApiKey" placeholder="Dán API Key (AIza... hoặc AQ...)" autocomplete="off" />
        <small style="color:var(--muted);font-size:0.76rem">Key được mã hóa AES-256-GCM trước khi lưu vào database và không hiển thị lại đầy đủ.</small>
      </div>
      <div class="field">
        <label for="kTier">Gói cước</label>
        <select id="kTier">
          <option value="paid">Paid (Pay-as-you-go — Khuyên dùng)</option>
          <option value="free">Free Tier (Dự phòng phụ)</option>
        </select>
      </div>
      <div class="field">
        <label for="kPriority">Thứ hạng ưu tiên (số nhỏ ưu tiên dùng trước)</label>
        <input type="text" id="kPriority" value="${keys.length ? 10 + keys.length : 1}" />
      </div>
      <label class="check-line"><input type="checkbox" id="kProbe" checked /><span>Kiểm tra kết nối trực tiếp tới Google Gemini ngay khi lưu</span></label>
      <div class="field"><label for="kNotes">Ghi chú (Project / Gmail sở hữu key)</label><input type="text" id="kNotes" placeholder="VD: Project baohanhone-prod-01" /></div>
    `;
    $("drawerBackdrop").classList.remove("hidden");
    setTimeout(() => $("kLabel").focus(), 40);
  }

  function openEditKeyDrawer(k) {
    drawerMode = "edit-key";
    editingTarget = k;
    $("drawerTitle").textContent = "Chỉnh sửa API Key";
    $("drawerSave").textContent = "Lưu thay đổi";
    setDrawerStatus("");
    $("drawerBody").innerHTML = `
      <div class="field"><label>Mã Key (đã mã hóa)</label><input type="text" value="${escapeHtml(k.keyMasked)}" disabled /></div>
      <div class="field"><label for="kLabel">Tên gợi nhớ *</label><input type="text" id="kLabel" value="${escapeHtml(k.label)}" /></div>
      <div class="field">
        <label for="kTier">Gói cước</label>
        <select id="kTier">
          <option value="paid" ${k.tier === "paid" ? "selected" : ""}>Paid (Pay-as-you-go)</option>
          <option value="free" ${k.tier === "free" ? "selected" : ""}>Free Tier</option>
        </select>
      </div>
      <div class="field"><label for="kPriority">Thứ hạng ưu tiên</label><input type="text" id="kPriority" value="${k.priority}" /></div>
      <label class="check-line"><input type="checkbox" id="kEnabled" ${k.isEnabled ? "checked" : ""} /><span>Kích hoạt key trong kho phân bổ</span></label>
      <label class="check-line"><input type="checkbox" id="kResetCooldown" /><span>Xóa trạng thái Cooldown / Hết quota để mở dùng lại ngay</span></label>
      <div class="field"><label for="kNotes">Ghi chú</label><input type="text" id="kNotes" value="${escapeHtml(k.notes)}" /></div>
    `;
    $("drawerBackdrop").classList.remove("hidden");
  }

  async function submitDrawer() {
    if (!drawerMode) return;
    setDrawerStatus("");
    $("drawerSave").disabled = true;
    try {
      if (drawerMode === "custom" && typeof customDrawerSave === "function") {
        await customDrawerSave($("drawerBody"));
        return;
      }

      if (drawerMode === "create-user") {
        const payload = {
          email: ($("fEmail").value || "").trim(),
          fullName: ($("fName").value || "").trim(),
          googleOnly: $("fGoogleOnly").checked,
          password: $("fPassword").value || "",
          role: $("fRole").value,
          branch: ($("fBranch")?.value || "").trim(),
          canCustomKb: Boolean($("fCanCustomKb")?.checked),
          isActive: $("fActive").checked,
          notes: ($("fNotes").value || "").trim(),
          allowedPlatforms: Array.from(document.querySelectorAll('input[name="fPlat"]:checked')).map((i) => i.value),
        };
        const { resp, data } = await apiFetch("/api/admin/users", { method: "POST", body: JSON.stringify(payload) });
        if (!resp.ok) return setDrawerStatus(data.detail || "Không thể tạo tài khoản.", true);
        toast(data.message || "Đã tạo tài khoản thành công.");
        await loadUsers();
        closeDrawer();
        return;
      }

      if (drawerMode === "edit-user" && editingTarget) {
        const payload = {
          fullName: ($("fName").value || "").trim(),
          role: $("fRole").value,
          branch: ($("fBranch")?.value || "").trim(),
          canCustomKb: Boolean($("fCanCustomKb")?.checked),
          isActive: $("fActive").checked,
          notes: ($("fNotes").value || "").trim(),
          allowedPlatforms: Array.from(document.querySelectorAll('input[name="fPlat"]:checked')).map((i) => i.value),
        };
        const { resp, data } = await apiFetch(`/api/admin/users/${encodeURIComponent(editingTarget.id)}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        if (!resp.ok) return setDrawerStatus(data.detail || "Không thể cập nhật.", true);
        toast("Đã cập nhật thông tin người dùng.");
        await loadUsers();
        closeDrawer();
        return;
      }

      if (drawerMode === "reset-user" && editingTarget) {
        const mode = document.querySelector('input[name="rMode"]:checked').value;
        const newPassword = $("rNewPw").value || "";
        const { resp, data } = await apiFetch(
          `/api/admin/users/${encodeURIComponent(editingTarget.id)}/reset-password`,
          { method: "POST", body: JSON.stringify({ mode, newPassword, redirectTo: `${window.location.origin}/` }) }
        );
        if (!resp.ok) return setDrawerStatus(data.detail || "Không thể đặt lại mật khẩu.", true);
        setDrawerStatus(data.message || "Thành công!");
        toast(data.message || "Đặt lại mật khẩu thành công.");
        if (data.recoveryLink) {
          const box = $("rLinkBox");
          box.classList.remove("hidden");
          box.innerHTML = `
            <label>Liên kết khôi phục 1 lần:</label>
            <div class="pw-gen-row">
              <input type="text" value="${escapeHtml(data.recoveryLink)}" readonly />
              <button type="button" class="btn-ghost-sm" id="copyLinkBtn">Sao chép</button>
            </div>
          `;
          $("copyLinkBtn").addEventListener("click", async (ev) => {
            await navigator.clipboard.writeText(data.recoveryLink);
            ev.currentTarget.textContent = "Đã chép";
          });
        } else if (mode === "direct") {
          setTimeout(closeDrawer, 800);
        }
        return;
      }

      if (drawerMode === "bulk-keys") {
        const prefix = ($("bkPrefix").value || "Key Dự phòng").trim() || "Key Dự phòng";
        const items = parseBulkKeysText($("bkTextarea").value, prefix);
        if (!items.length) {
          return setDrawerStatus("Vui lòng dán ít nhất 1 API Key hợp lệ (mỗi dòng 1 key).", true);
        }
        setDrawerStatus(`Đang mã hóa và kiểm tra ${items.length} API Key…`);
        const { resp, data } = await apiFetch("/api/admin/keys", {
          method: "POST",
          body: JSON.stringify({
            items,
            labelPrefix: prefix,
            tier: $("bkTier").value,
            startPriority: Number($("bkStartPrio").value || 10),
            probe: $("bkProbe").checked,
            notes: ($("bkNotes").value || "").trim(),
          }),
        });
        if (!resp.ok) return setDrawerStatus(data.detail || "Không thể nhập danh sách API Key.", true);
        toast(data.message || `Đã nhập ${data.added?.length || 0} API Key.`);
        await loadKeys();
        closeDrawer();
        return;
      }

      if (drawerMode === "create-key") {
        const payload = {
          label: ($("kLabel").value || "").trim(),
          apiKey: ($("kApiKey").value || "").trim(),
          tier: $("kTier").value,
          priority: Number($("kPriority").value || 10),
          probe: $("kProbe").checked,
          notes: ($("kNotes").value || "").trim(),
        };
        setDrawerStatus("Đang mã hóa và kiểm tra kết nối Gemini…");
        const { resp, data } = await apiFetch("/api/admin/keys", { method: "POST", body: JSON.stringify(payload) });
        if (!resp.ok) return setDrawerStatus(data.detail || "Không thể thêm API Key.", true);
        toast(data.message || "Đã thêm API Key.");
        await loadKeys();
        closeDrawer();
        return;
      }

      if (drawerMode === "edit-key" && editingTarget) {
        const payload = {
          label: ($("kLabel").value || "").trim(),
          tier: $("kTier").value,
          priority: Number($("kPriority").value || 10),
          isEnabled: $("kEnabled").checked,
          resetCooldown: $("kResetCooldown").checked,
          notes: ($("kNotes").value || "").trim(),
        };
        const { resp, data } = await apiFetch(`/api/admin/keys/${encodeURIComponent(editingTarget.id)}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        if (!resp.ok) return setDrawerStatus(data.detail || "Không thể cập nhật API Key.", true);
        toast("Đã cập nhật API Key.");
        await loadKeys();
        closeDrawer();
      }
    } finally {
      $("drawerSave").disabled = false;
    }
  }

  function confirmDialog(title, desc, okLabel, onConfirm) {
    $("confirmTitle").textContent = title;
    $("confirmDesc").textContent = desc;
    $("confirmOk").textContent = okLabel;
    $("confirmBackdrop").classList.remove("hidden");
    const close = () => {
      $("confirmBackdrop").classList.add("hidden");
      $("confirmOk").onclick = null;
      $("confirmCancel").onclick = null;
    };
    $("confirmCancel").onclick = close;
    $("confirmOk").onclick = async () => {
      $("confirmOk").disabled = true;
      try { await onConfirm(); } finally {
        $("confirmOk").disabled = false;
        close();
      }
    };
  }

  function initTheme() {
    const saved = localStorage.getItem(THEME_KEY) || "dark";
    document.documentElement.dataset.theme = saved;
    $("themeToggleBtn").addEventListener("click", () => {
      const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = next;
      localStorage.setItem(THEME_KEY, next);
    });
  }

  function bindEvents() {
    document.querySelectorAll(".nav-item[data-tab]").forEach((btn) =>
      btn.addEventListener("click", () => switchTab(btn.dataset.tab))
    );

    $("togglePwBtn").addEventListener("click", () => {
      const i = $("loginPassword");
      i.type = i.type === "password" ? "text" : "password";
    });
    $("openForgotBtn").addEventListener("click", () => {
      setAlert("");
      $("forgotEmail").value = $("loginEmail").value.trim();
      showPane("forgot");
    });
    $("backLoginBtn").addEventListener("click", () => {
      setAlert("");
      showPane("login");
    });

    $("loginForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      setAlert("");
      $("loginSubmitBtn").disabled = true;
      try {
        const resp = await fetch("/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: $("loginEmail").value.trim(), password: $("loginPassword").value }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok) return setAlert(data.detail || "Đăng nhập thất bại.");
        saveSession({ accessToken: data.accessToken, refreshToken: data.refreshToken, expiresAt: data.expiresAt, user: data.user });
        currentUser = data.user;
        $("loginPassword").value = "";
        showDashboard();
      } catch {
        setAlert("Không thể kết nối máy chủ.");
      } finally {
        $("loginSubmitBtn").disabled = false;
      }
    });

    $("googleLoginBtn").addEventListener("click", async () => {
      if (!supabaseClient) return setAlert("Chưa kết nối được Supabase Auth.");
      setAlert("");
      $("googleLoginBtn").disabled = true;
      try {
        const { error } = await supabaseClient.auth.signInWithOAuth({
          provider: "google",
          options: { redirectTo: `${window.location.origin}/`, queryParams: { prompt: "select_account" } },
        });
        if (error) setAlert(error.message);
      } finally {
        $("googleLoginBtn").disabled = false;
      }
    });

    $("forgotForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      setAlert("");
      $("forgotSubmitBtn").disabled = true;
      try {
        const resp = await fetch("/api/auth/forgot-password", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: $("forgotEmail").value.trim(), redirectTo: `${window.location.origin}/` }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok) return setAlert(data.detail || "Không thể gửi yêu cầu.");
        setAlert(data.message, "success");
      } finally {
        $("forgotSubmitBtn").disabled = false;
      }
    });

    $("recoveryForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const pw1 = $("recoveryPw1").value;
      const pw2 = $("recoveryPw2").value;
      if (pw1.length < 6) return setAlert("Mật khẩu mới cần ít nhất 6 ký tự.");
      if (pw1 !== pw2) return setAlert("Mật khẩu xác nhận chưa khớp.");
      $("recoverySubmitBtn").disabled = true;
      try {
        const { resp, data } = await apiFetch("/api/auth/change-password", {
          method: "POST",
          body: JSON.stringify({ newPassword: pw1 }),
        });
        if (!resp.ok) return setAlert(data.detail || "Không thể đổi mật khẩu.");
        toast("Đã cập nhật mật khẩu mới.");
        showDashboard();
      } finally {
        $("recoverySubmitBtn").disabled = false;
      }
    });

    $("logoutBtn").addEventListener("click", async () => {
      saveSession(null);
      currentUser = null;
      try { await supabaseClient?.auth?.signOut(); } catch {}
      showAuth("Bạn đã đăng xuất.", "info");
    });

    // Users toolbar
    $("refreshBtn").addEventListener("click", loadUsers);
    $("addUserBtn").addEventListener("click", openCreateUserDrawer);
    $("searchInput").addEventListener("input", renderUsers);
    $("roleFilter").addEventListener("change", renderUsers);
    $("statusFilter").addEventListener("change", renderUsers);

    // Keys toolbar
    $("addKeyBtn").addEventListener("click", openCreateKeyDrawer);
    $("bulkAddKeysBtn").addEventListener("click", openBulkKeysDrawer);
    $("probeAllKeysBtn").addEventListener("click", async () => {
      $("probeAllKeysBtn").disabled = true;
      try {
        const { resp, data } = await apiFetch("/api/admin/keys/all/probe", { method: "POST" });
        if (!resp.ok) toast(data.detail || "Lỗi kiểm tra key.", "err");
        else toast(data.message || "Đã kiểm tra tất cả API Key.");
        await loadKeys();
      } finally {
        $("probeAllKeysBtn").disabled = false;
      }
    });
    $("poolStrategySelect").addEventListener("change", async (e) => {
      const allocationStrategy = e.target.value;
      const { resp, data } = await apiFetch("/api/admin/keys/settings", {
        method: "PATCH",
        body: JSON.stringify({ allocationStrategy }),
      });
      if (!resp.ok) toast(data.detail || "Không thể lưu chiến lược.", "err");
      else toast("Đã cập nhật chiến lược phân bổ API Key.");
    });

    // Drawer events
    $("drawerClose").addEventListener("click", closeDrawer);
    $("drawerCancel").addEventListener("click", closeDrawer);
    $("drawerBackdrop").addEventListener("click", (e) => { if (e.target === $("drawerBackdrop")) closeDrawer(); });
    $("drawerSave").addEventListener("click", submitDrawer);

    // Users table interactions
    $("usersList").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-user-act]");
      if (!btn) return;
      const u = users.find((x) => x.id === btn.dataset.id);
      if (!u) return;
      if (btn.dataset.userAct === "edit") openEditUserDrawer(u);
      else if (btn.dataset.userAct === "reset") openResetUserDrawer(u);
      else if (btn.dataset.userAct === "delete") {
        confirmDialog(
          "Xóa tài khoản người dùng",
          `Bạn có chắc muốn xóa "${u.email}"? Người dùng sẽ mất quyền truy cập ngay lập tức.`,
          "Xóa tài khoản",
          async () => {
            const { resp, data } = await apiFetch(`/api/admin/users/${encodeURIComponent(u.id)}`, { method: "DELETE" });
            if (!resp.ok) toast(data.detail || "Không thể xóa tài khoản.", "err");
            else { toast(`Đã xóa ${u.email}.`); await loadUsers(); }
          }
        );
      }
    });

    $("usersList").addEventListener("change", async (e) => {
      const cb = e.target.closest("input[data-user-toggle]");
      if (!cb) return;
      const id = cb.dataset.userToggle;
      const next = cb.checked;
      cb.disabled = true;
      try {
        const { resp, data } = await apiFetch(`/api/admin/users/${encodeURIComponent(id)}`, {
          method: "PATCH",
          body: JSON.stringify({ isActive: next }),
        });
        if (!resp.ok) { cb.checked = !next; toast(data.detail || "Không thể đổi trạng thái.", "err"); }
        else { toast(next ? "Đã cấp quyền truy cập." : "Đã khóa tài khoản."); await loadUsers(); }
      } finally { cb.disabled = false; }
    });

    // Keys table interactions
    $("keysList").addEventListener("click", async (e) => {
      const btn = e.target.closest("button[data-key-act]");
      if (!btn) return;
      const k = keys.find((x) => x.id === btn.dataset.id);
      if (!k) return;
      if (btn.dataset.keyAct === "edit") openEditKeyDrawer(k);
      else if (btn.dataset.keyAct === "probe") {
        btn.disabled = true;
        try {
          const { resp, data } = await apiFetch(`/api/admin/keys/${encodeURIComponent(k.id)}/probe`, { method: "POST" });
          if (!resp.ok) toast(data.detail || "Lỗi kiểm tra key.", "err");
          else toast(data.message || "Đã kiểm tra key.");
          await loadKeys();
        } finally { btn.disabled = false; }
      } else if (btn.dataset.keyAct === "delete") {
        confirmDialog(
          "Xóa API Key khỏi kho",
          `Bạn có chắc muốn xóa "${k.label}" (${k.keyMasked})?`,
          "Xóa API Key",
          async () => {
            const { resp, data } = await apiFetch(`/api/admin/keys/${encodeURIComponent(k.id)}`, { method: "DELETE" });
            if (!resp.ok) toast(data.detail || "Không thể xóa API Key.", "err");
            else { toast(`Đã xóa "${k.label}".`); await loadKeys(); }
          }
        );
      }
    });

    $("keysList").addEventListener("change", async (e) => {
      const cb = e.target.closest("input[data-key-toggle]");
      if (!cb) return;
      const id = cb.dataset.keyToggle;
      const next = cb.checked;
      cb.disabled = true;
      try {
        const { resp, data } = await apiFetch(`/api/admin/keys/${encodeURIComponent(id)}`, {
          method: "PATCH",
          body: JSON.stringify({ isEnabled: next }),
        });
        if (!resp.ok) { cb.checked = !next; toast(data.detail || "Không thể đổi trạng thái key.", "err"); }
        else { toast(next ? "Đã bật API Key." : "Đã tạm tắt API Key."); await loadKeys(); }
      } finally { cb.disabled = false; }
    });

    // Change Password modal
    const closePw = () => {
      $("changePwBackdrop").classList.add("hidden");
      $("changePw1").value = "";
      $("changePw2").value = "";
      $("changePwStatus").textContent = "";
    };
    $("openChangePwBtn").addEventListener("click", () => {
      $("changePwBackdrop").classList.remove("hidden");
      setTimeout(() => $("changePw1").focus(), 40);
    });
    $("changePwClose").addEventListener("click", closePw);
    $("changePwCancel").addEventListener("click", closePw);
    $("changePwForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const pw1 = $("changePw1").value;
      const pw2 = $("changePw2").value;
      if (pw1.length < 6) {
        $("changePwStatus").textContent = "Mật khẩu cần ít nhất 6 ký tự.";
        $("changePwStatus").className = "drawer-status err";
        return;
      }
      if (pw1 !== pw2) {
        $("changePwStatus").textContent = "Mật khẩu xác nhận không khớp.";
        $("changePwStatus").className = "drawer-status err";
        return;
      }
      const { resp, data } = await apiFetch("/api/auth/change-password", {
        method: "POST",
        body: JSON.stringify({ newPassword: pw1 }),
      });
      if (!resp.ok) {
        $("changePwStatus").textContent = data.detail || "Không thể đổi mật khẩu.";
        $("changePwStatus").className = "drawer-status err";
        return;
      }
      toast("Đã đổi mật khẩu thành công.");
      closePw();
    });
  }

  async function boot() {
    initTheme();
    bindEvents();
    if (window.AdminKbController) {
      kbController = new window.AdminKbController({
        apiFetch,
        toast,
        confirmDialog,
        openCustomDrawer,
        closeDrawer,
        setDrawerStatus,
      });
    }
    showPane("checking");
    try {
      const cfg = await (await fetch("/api/auth/config")).json();
      if (!cfg.enabled) return showAuth("Chưa cấu hình biến môi trường Supabase trên Vercel.");
      supabaseClient = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
        auth: { flowType: "pkce", detectSessionInUrl: false, persistSession: true, autoRefreshToken: false },
      });
      if (await handleOAuthReturn()) return;
      session = loadSession();
      if (session?.accessToken || session?.refreshToken) {
        await verifySession({ accessToken: session.accessToken, refreshToken: session.refreshToken });
        return;
      }
      showAuth("");
    } catch {
      showAuth("Không thể kết nối máy chủ quản trị.");
    }
  }

  boot();
})();
