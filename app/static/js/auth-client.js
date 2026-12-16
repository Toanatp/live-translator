/**
 * Client-side Authentication Guard for Live Translator (Web, Electron Desktop, Capacitor Mobile).
 * - Transparently attaches Supabase JWT & X-Client-Platform to all /api/* and /ws/* calls.
 * - Handles Email/Password login, Google OAuth (PKCE), Forgot Password, Recovery Reset, and Change Password.
 * - Enforces strict whitelist feedback when an unauthorized Google email attempts to sign in.
 */
(function () {
  const SESSION_KEY = "lt_auth_session_v1";
  const BRANCH_KEY = "lt_active_branch_v1";

  function detectClientPlatform() {
    if (window.LiveTranslatorPlatform?.isNativeMobile) return "mobile";
    if (window.LiveTranslatorPlatform?.isDesktop || window.liveTranslatorDesktop?.isDesktop) return "desktop";
    return "web";
  }

  const clientPlatform = detectClientPlatform();

  function loadStoredSession() {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.accessToken === "string" && parsed.accessToken) {
        return parsed;
      }
    } catch {
      // ignore corrupted storage
    }
    return null;
  }

  function saveStoredSession(sess) {
    if (!sess || !sess.accessToken) {
      localStorage.removeItem(SESSION_KEY);
      return;
    }
    localStorage.setItem(
      SESSION_KEY,
      JSON.stringify({
        accessToken: sess.accessToken,
        refreshToken: sess.refreshToken || "",
        expiresAt: sess.expiresAt || null,
        user: sess.user || null,
      })
    );
  }

  function clearStoredSession() {
    localStorage.removeItem(SESSION_KEY);
  }

  let currentSession = loadStoredSession();
  let currentUser = currentSession?.user || null;
  let authEnabled = true;
  let adminPortalUrl = "https://live-translator-admin.vercel.app";
  let supabaseClient = null;
  let kbRealtimeChannel = null;
  let lastNotifiedKbVersion = 0;
  let availableBranches = [];
  let refreshPromise = null;
  let readyResolved = false;
  let resolveReady;
  const readyPromise = new Promise((r) => {
    resolveReady = r;
  });
  const authListeners = new Set();

  function notifyAuthListeners(eventName) {
    for (const fn of authListeners) {
      try {
        fn({ event: eventName, user: currentUser, enabled: authEnabled });
      } catch (err) {
        console.warn("[Auth] listener error:", err);
      }
    }
  }

  function markReady() {
    if (!readyResolved) {
      readyResolved = true;
      resolveReady({ enabled: authEnabled, user: currentUser });
    }
  }

  // --- Patch global fetch / WebSocket / Audio BEFORE app.js runs ---
  const rawFetch = window.fetch.bind(window);

  function isOwnApiUrl(urlStr) {
    if (!urlStr || typeof urlStr !== "string") return false;
    if (urlStr.startsWith("/api/")) return true;
    const base = window.LiveTranslatorPlatform?.getServerUrl?.() || "";
    if (base && urlStr.startsWith(base + "/api/")) return true;
    try {
      const u = new URL(urlStr, window.location.href);
      if (u.origin === window.location.origin && u.pathname.startsWith("/api/")) return true;
    } catch {
      // ignore
    }
    return false;
  }

  function isPublicAuthPath(urlStr) {
    try {
      const u = new URL(urlStr, window.location.href);
      return (
        u.pathname === "/api/health" ||
        u.pathname === "/api/auth/config" ||
        u.pathname === "/api/auth/login" ||
        u.pathname === "/api/auth/verify" ||
        u.pathname === "/api/auth/refresh" ||
        u.pathname === "/api/auth/forgot-password"
      );
    } catch {
      return false;
    }
  }

  async function tryRefreshAccessToken() {
    if (!currentSession?.refreshToken) return false;
    if (refreshPromise) return refreshPromise;
    refreshPromise = (async () => {
      try {
        const res = await rawFetch("/api/auth/refresh", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Client-Platform": clientPlatform,
          },
          body: JSON.stringify({ refreshToken: currentSession.refreshToken }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok || !data.accessToken) {
          if (res.status === 403 || res.status === 401) {
            forceSignOutWithNotice(data.detail || "Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.");
          }
          return false;
        }
        currentSession = {
          accessToken: data.accessToken,
          refreshToken: data.refreshToken || currentSession.refreshToken,
          expiresAt: data.expiresAt || null,
          user: data.user || currentUser,
        };
        currentUser = currentSession.user;
        saveStoredSession(currentSession);
        syncUserChrome();
        return true;
      } catch {
        return false;
      } finally {
        refreshPromise = null;
      }
    })();
    return refreshPromise;
  }

  window.fetch = async function patchedAuthFetch(input, init) {
    const urlStr = typeof input === "string" ? input : input instanceof Request ? input.url : "";
    if (!isOwnApiUrl(urlStr)) {
      return rawFetch(input, init);
    }

    const headers = new Headers(
      init?.headers || (input instanceof Request ? input.headers : undefined) || {}
    );
    headers.set("X-Client-Platform", clientPlatform);
    if (currentSession?.accessToken && !headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${currentSession.accessToken}`);
    }

    const nextInit = { ...(init || {}), headers };
    let resp = await rawFetch(input, nextInit);

    if (authEnabled && !isPublicAuthPath(urlStr)) {
      if (resp.status === 401 && currentSession?.refreshToken) {
        const refreshed = await tryRefreshAccessToken();
        if (refreshed && currentSession?.accessToken) {
          const retryHeaders = new Headers(headers);
          retryHeaders.set("Authorization", `Bearer ${currentSession.accessToken}`);
          resp = await rawFetch(input, { ...nextInit, headers: retryHeaders });
        }
      }
      if (resp.status === 401 || resp.status === 403) {
        const clone = resp.clone();
        const errData = await clone.json().catch(() => ({}));
        if (
          errData?.code === "ACCOUNT_DISABLED" ||
          errData?.code === "NOT_AUTHORIZED" ||
          errData?.code === "PLATFORM_NOT_ALLOWED" ||
          (resp.status === 401 && currentUser)
        ) {
          forceSignOutWithNotice(
            errData?.detail || "Phiên đăng nhập không còn hợp lệ. Vui lòng đăng nhập lại."
          );
        }
      }
    }

    return resp;
  };

  function appendAuthParamsToWsUrl(url) {
    if (typeof url !== "string") return url;
    try {
      const parsed = new URL(url, window.location.href);
      if (parsed.pathname.startsWith("/ws/") && !parsed.pathname.startsWith("/ws/dual/")) {
        if (currentSession?.accessToken && !parsed.searchParams.has("token")) {
          parsed.searchParams.set("token", currentSession.accessToken);
        }
        if (!parsed.searchParams.has("platform")) {
          parsed.searchParams.set("platform", clientPlatform);
        }
        return parsed.toString();
      }
    } catch {
      // ignore
    }
    return url;
  }

  const BaseWebSocket = window.WebSocket;
  function AuthPatchedWebSocket(url, protocols) {
    const authedUrl = appendAuthParamsToWsUrl(url);
    return protocols !== undefined
      ? new BaseWebSocket(authedUrl, protocols)
      : new BaseWebSocket(authedUrl);
  }
  AuthPatchedWebSocket.prototype = BaseWebSocket.prototype;
  AuthPatchedWebSocket.CONNECTING = BaseWebSocket.CONNECTING;
  AuthPatchedWebSocket.OPEN = BaseWebSocket.OPEN;
  AuthPatchedWebSocket.CLOSING = BaseWebSocket.CLOSING;
  AuthPatchedWebSocket.CLOSED = BaseWebSocket.CLOSED;
  window.WebSocket = AuthPatchedWebSocket;

  const BaseAudio = window.Audio;
  function AuthPatchedAudio(src) {
    if (typeof src === "string" && currentSession?.accessToken && src.includes("/api/voice-preview/")) {
      try {
        const u = new URL(src, window.location.href);
        if (!u.searchParams.has("token")) {
          u.searchParams.set("token", currentSession.accessToken);
          u.searchParams.set("platform", clientPlatform);
        }
        return new BaseAudio(u.toString());
      } catch {
        // fallback below
      }
    }
    return src !== undefined ? new BaseAudio(src) : new BaseAudio();
  }
  AuthPatchedAudio.prototype = BaseAudio.prototype;
  window.Audio = AuthPatchedAudio;

  // --- UI Helpers ---
  let els = {};

  function bindDomElements() {
    els = {
      overlay: document.getElementById("authOverlay"),
      loadingBox: document.getElementById("authCheckingBox"),
      loginPane: document.getElementById("authLoginPane"),
      forgotPane: document.getElementById("authForgotPane"),
      recoveryPane: document.getElementById("authRecoveryPane"),
      alertBox: document.getElementById("authAlertBox"),
      alertText: document.getElementById("authAlertText"),
      loginForm: document.getElementById("authLoginForm"),
      emailInput: document.getElementById("authEmailInput"),
      passwordInput: document.getElementById("authPasswordInput"),
      togglePwBtn: document.getElementById("authTogglePwBtn"),
      loginSubmitBtn: document.getElementById("authLoginSubmitBtn"),
      googleBtn: document.getElementById("authGoogleBtn"),
      forgotLinkBtn: document.getElementById("authForgotLinkBtn"),
      forgotForm: document.getElementById("authForgotForm"),
      forgotEmailInput: document.getElementById("authForgotEmailInput"),
      forgotSubmitBtn: document.getElementById("authForgotSubmitBtn"),
      forgotBackBtn: document.getElementById("authForgotBackBtn"),
      recoveryForm: document.getElementById("authRecoveryForm"),
      recoveryPw1: document.getElementById("authRecoveryPw1"),
      recoveryPw2: document.getElementById("authRecoveryPw2"),
      recoverySubmitBtn: document.getElementById("authRecoverySubmitBtn"),
      // Sidebar account chrome
      footerName: document.getElementById("sidebarFooterName"),
      footerSub: document.getElementById("sidebarFooterSub"),
      footerMenuAdminBtn: document.getElementById("openAdminUsersMenu"),
      footerMenuChangePwBtn: document.getElementById("openChangePasswordMenu"),
      footerMenuLogoutBtn: document.getElementById("authLogoutMenuBtn"),
      footerAuthDivider: document.getElementById("sidebarAuthDivider"),
      settingsAdminGroup: document.getElementById("settingsAdminGroup"),
      settingsAdminTabBtn: document.getElementById("settingsAdminTabBtn"),
      // Change password modal
      changePwBackdrop: document.getElementById("changePwBackdrop"),
      changePwForm: document.getElementById("changePwForm"),
      changePwInput1: document.getElementById("changePwInput1"),
      changePwInput2: document.getElementById("changePwInput2"),
      changePwStatus: document.getElementById("changePwStatus"),
      changePwClose: document.getElementById("changePwClose"),
      changePwCancel: document.getElementById("changePwCancel"),
    };
  }

  function setAuthAlert(message, type = "error") {
    if (!els.alertBox || !els.alertText) return;
    if (!message) {
      els.alertBox.classList.add("hidden");
      els.alertBox.dataset.type = "";
      els.alertText.textContent = "";
      return;
    }
    els.alertBox.dataset.type = type;
    els.alertText.textContent = message;
    els.alertBox.classList.remove("hidden");
  }

  function showAuthPane(paneName) {
    if (!els.overlay) return;
    els.loadingBox?.classList.toggle("hidden", paneName !== "checking");
    els.loginPane?.classList.toggle("hidden", paneName !== "login");
    els.forgotPane?.classList.toggle("hidden", paneName !== "forgot");
    els.recoveryPane?.classList.toggle("hidden", paneName !== "recovery");
  }

  function showLoginScreen(alertMessage = "", alertType = "error") {
    document.body.classList.add("auth-locked");
    if (els.overlay) {
      els.overlay.classList.remove("hidden");
    }
    showAuthPane("login");
    setAuthAlert(alertMessage, alertType);
    if (els.emailInput && !els.emailInput.value) {
      setTimeout(() => els.emailInput?.focus(), 60);
    }
  }

  function hideLoginScreen() {
    document.body.classList.remove("auth-locked");
    if (els.overlay) {
      els.overlay.classList.add("hidden");
    }
    setAuthAlert("");
  }

  function syncUserChrome() {
    const isAdmin = Boolean(currentUser && currentUser.role === "admin");
    const loggedIn = Boolean(authEnabled && currentUser);

    if (els.footerName) {
      els.footerName.textContent = loggedIn
        ? currentUser.fullName || currentUser.email.split("@")[0]
        : "Live Translator";
    }
    if (els.footerSub) {
      if (loggedIn) {
        const roleLabel = isAdmin ? "Admin" : "Nhân viên";
        els.footerSub.textContent = `${roleLabel} · ${currentUser.email}`;
      } else {
        els.footerSub.textContent = "Cài đặt & Tiện ích";
      }
    }

    if (els.footerAuthDivider) els.footerAuthDivider.hidden = !loggedIn;
    if (els.footerMenuAdminBtn) els.footerMenuAdminBtn.hidden = !(loggedIn && isAdmin);
    if (els.footerMenuChangePwBtn) els.footerMenuChangePwBtn.hidden = !loggedIn;
    if (els.footerMenuLogoutBtn) els.footerMenuLogoutBtn.hidden = !loggedIn;
    if (els.settingsAdminGroup) els.settingsAdminGroup.hidden = !(loggedIn && isAdmin);
    if (els.settingsAdminTabBtn) els.settingsAdminTabBtn.hidden = !(loggedIn && isAdmin);
  }

  function stopKbRealtime() {
    if (kbRealtimeChannel && supabaseClient) {
      try {
        supabaseClient.removeChannel(kbRealtimeChannel);
      } catch {
        // ignore
      }
    }
    kbRealtimeChannel = null;
  }

  function getActiveBranch() {
    const saved = localStorage.getItem(BRANCH_KEY);
    if (saved !== null) return saved.trim();
    return String(currentUser?.branch || "").trim();
  }

  async function setActiveBranch(branch, { silent = false } = {}) {
    const clean = String(branch || "").trim();
    localStorage.setItem(BRANCH_KEY, clean);
    return syncKnowledgeNow({ force: true, silent, branch: clean });
  }

  function getAvailableBranches() {
    return [...availableBranches];
  }

  async function syncKnowledgeNow({ force = true, silent = false, branch = undefined } = {}) {
    const targetBranch = branch !== undefined ? String(branch || "").trim() : getActiveBranch();
    try {
      const resp = await window.fetch("/api/knowledge/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ force, branch: targetBranch }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) {
        return { ok: false, detail: data.detail || "Không thể đồng bộ kho kiến thức." };
      }
      if (Array.isArray(data.branches)) {
        availableBranches = data.branches;
      }
      if (data.version) lastNotifiedKbVersion = Math.max(lastNotifiedKbVersion, Number(data.version));
      window.dispatchEvent(new CustomEvent("lt:kb-synced", { detail: data }));
      if (!silent) {
        const brLabel = targetBranch ? ` · CN ${targetBranch}` : " · Toàn hệ thống";
        showKbSyncToast({
          version: data.version,
          summary: `Đã đồng bộ kho kiến thức mới nhất (v${data.version}${brLabel})!`,
          done: true,
        });
      }
      return data;
    } catch {
      return { ok: false, detail: "Lỗi kết nối khi đồng bộ kho kiến thức." };
    }
  }

  function showKbSyncToast({ version, summary, done = false }) {
    const stack = document.getElementById("flashToastStack");
    if (!stack) return;
    const existing = stack.querySelector('[data-toast-id="kb-sync-update"]');
    if (existing) existing.remove();

    const el = document.createElement("div");
    el.className = `flash-toast ${done ? "is-kb-done" : "is-kb-update"}`;
    el.dataset.toastId = "kb-sync-update";

    const dismiss = () => {
      el.classList.add("is-leaving");
      setTimeout(() => el.remove(), 220);
    };

    if (done) {
      el.innerHTML = `
        <div class="flash-toast-body">
          <div class="flash-toast-title">Đồng bộ hoàn tất</div>
          <div class="flash-toast-msg"></div>
        </div>
        <button type="button" class="flash-toast-close" aria-label="Đóng">✕</button>
      `;
      el.querySelector(".flash-toast-msg").textContent = summary || `Đã đồng bộ v${version}`;
      el.querySelector(".flash-toast-close").addEventListener("click", dismiss);
      stack.appendChild(el);
      setTimeout(dismiss, 3600);
      return;
    }

    el.innerHTML = `
      <div class="flash-toast-body">
        <div class="flash-toast-title">Kho kiến thức có cập nhật mới (v${Number(version || 1)})</div>
        <div class="flash-toast-msg"></div>
        <div class="flash-toast-actions">
          <button type="button" class="flash-toast-btn flash-toast-btn-primary" data-kb-sync-go>Đồng bộ ngay</button>
          <button type="button" class="flash-toast-btn" data-kb-sync-later>Để sau</button>
        </div>
      </div>
      <button type="button" class="flash-toast-close" aria-label="Đóng">✕</button>
    `;
    el.querySelector(".flash-toast-msg").textContent =
      summary || "Quản trị viên vừa cập nhật tài liệu hoặc tình huống mới.";
    el.querySelector(".flash-toast-close").addEventListener("click", dismiss);
    el.querySelector("[data-kb-sync-later]").addEventListener("click", dismiss);

    const goBtn = el.querySelector("[data-kb-sync-go]");
    goBtn.addEventListener("click", async () => {
      goBtn.disabled = true;
      goBtn.textContent = "Đang đồng bộ…";
      const res = await syncKnowledgeNow({ force: true, silent: false });
      if (!res.ok) {
        goBtn.disabled = false;
        goBtn.textContent = "Thử lại";
        el.querySelector(".flash-toast-msg").textContent = res.detail || "Lỗi đồng bộ.";
      }
    });

    stack.appendChild(el);
  }

  async function startKbRealtimeAndCheck() {
    if (!authEnabled || !currentUser || !currentSession?.accessToken) return;
    // 1. Check current synced version & fetch available branch list
    try {
      const activeBranch = getActiveBranch();
      const resp = await window.fetch("/api/knowledge/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ checkOnly: true, branch: activeBranch }),
      });
      const info = await resp.json().catch(() => ({}));
      if (resp.ok && info.ok) {
        if (Array.isArray(info.branches)) {
          availableBranches = info.branches;
          window.dispatchEvent(new CustomEvent("lt:branches-updated", { detail: { branches: availableBranches, activeBranch } }));
        }
        if (Number(info.currentVersion || 0) === 0 && Number(info.latestVersion || 0) > 0) {
          // First-time bootstrap sync silently so user immediately gets Company + Branch KB
          await syncKnowledgeNow({ force: true, silent: true, branch: activeBranch });
        } else if (info.hasUpdate && Number(info.latestVersion) > lastNotifiedKbVersion) {
          lastNotifiedKbVersion = Number(info.latestVersion);
          showKbSyncToast({
            version: info.latestVersion,
            summary: info.lastChangeSummary,
          });
        } else if (info.latestVersion) {
          lastNotifiedKbVersion = Number(info.latestVersion);
        }
      }
    } catch {
      // ignore offline check failure
    }

    // 2. Subscribe to Supabase Realtime push updates on public.kb_sync_meta
    if (!supabaseClient || kbRealtimeChannel) return;
    try {
      if (supabaseClient.realtime && typeof supabaseClient.realtime.setAuth === "function") {
        supabaseClient.realtime.setAuth(currentSession.accessToken);
      }
      kbRealtimeChannel = supabaseClient
        .channel("lt-kb-sync-meta")
        .on(
          "postgres_changes",
          { event: "UPDATE", schema: "public", table: "kb_sync_meta" },
          (payload) => {
            const row = payload && payload.new;
            if (!row) return;
            const nextVer = Number(row.version || 0);
            const changedBranch = String(row.changed_branch || "").trim();
            const myBranch = getActiveBranch();
            // Only notify if change is Global or targets this user's currently selected branch
            if (changedBranch && changedBranch !== myBranch) return;
            if (nextVer > lastNotifiedKbVersion) {
              lastNotifiedKbVersion = nextVer;
              showKbSyncToast({
                version: nextVer,
                summary: row.last_change_summary || "Quản trị viên vừa cập nhật kho kiến thức.",
              });
            }
          }
        )
        .subscribe();
    } catch (err) {
      console.warn("[KB Realtime] subscribe skipped:", err);
    }
  }

  async function forceSignOutWithNotice(message, type = "error") {
    stopKbRealtime();
    const hadUser = Boolean(currentUser);
    currentSession = null;
    currentUser = null;
    clearStoredSession();
    try {
      await supabaseClient?.auth?.signOut();
    } catch {
      // ignore
    }
    syncUserChrome();
    showLoginScreen(message, type);
    if (hadUser) {
      notifyAuthListeners("logout");
    }
  }

  async function logout() {
    const prevToken = currentSession?.accessToken || "";
    try {
      await rawFetch("/api/auth/logout", {
        method: "POST",
        headers: prevToken ? { Authorization: `Bearer ${prevToken}` } : {},
      });
    } catch {
      // ignore
    }
    await forceSignOutWithNotice("Bạn đã đăng xuất.", "info");
  }

  async function verifyAndEnterApp({ accessToken, refreshToken = "", touchLogin = false, fromOAuth = false, isRecovery = false }) {
    const resp = await rawFetch("/api/auth/verify", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Client-Platform": clientPlatform,
      },
      body: JSON.stringify({ accessToken, refreshToken, touchLogin, fromOAuth }),
    });
    const data = await resp.json().catch(() => ({}));

    if (!resp.ok || !data.ok) {
      currentSession = null;
      currentUser = null;
      clearStoredSession();
      try {
        await supabaseClient?.auth?.signOut();
      } catch {
        // ignore
      }
      syncUserChrome();
      showLoginScreen(
        data.detail || "Tài khoản chưa được cấp quyền truy cập. Vui lòng liên hệ Quản trị viên.",
        "error"
      );
      return false;
    }

    currentSession = {
      accessToken: data.accessToken || accessToken,
      refreshToken: data.refreshToken || refreshToken,
      expiresAt: data.expiresAt || null,
      user: data.user,
    };
    currentUser = data.user;
    saveStoredSession(currentSession);
    syncUserChrome();

    if (isRecovery) {
      document.body.classList.add("auth-locked");
      els.overlay?.classList.remove("hidden");
      showAuthPane("recovery");
      setAuthAlert("Xác thực liên kết thành công. Vui lòng đặt mật khẩu mới của bạn.", "info");
      setTimeout(() => els.recoveryPw1?.focus(), 60);
      return true;
    }

    hideLoginScreen();
    markReady();
    notifyAuthListeners("login");
    startKbRealtimeAndCheck();
    return true;
  }

  function cleanAuthUrlParams() {
    try {
      const url = new URL(window.location.href);
      const authParams = [
        "code",
        "error",
        "error_code",
        "error_description",
        "access_token",
        "refresh_token",
        "type",
        "expires_in",
        "token_type",
      ];
      let changed = false;
      for (const key of authParams) {
        if (url.searchParams.has(key)) {
          url.searchParams.delete(key);
          changed = true;
        }
      }
      if (url.hash && /(access_token|error|type=recovery|refresh_token)=/i.test(url.hash)) {
        url.hash = "";
        changed = true;
      }
      if (changed) {
        window.history.replaceState({}, document.title, url.pathname + url.search);
      }
    } catch {
      // ignore
    }
  }

  function parseOAuthCallbackParams(hrefStr) {
    const url = new URL(hrefStr, window.location.origin);
    const search = url.searchParams;
    const hashRaw = (url.hash || "").replace(/^#/, "");
    const hash = new URLSearchParams(hashRaw);
    const get = (k) => search.get(k) || hash.get(k) || "";
    return {
      code: get("code"),
      accessToken: get("access_token"),
      refreshToken: get("refresh_token"),
      type: get("type"),
      error: get("error"),
      errorCode: get("error_code"),
      errorDescription: get("error_description"),
    };
  }

  function mapOAuthErrorToVietnamese(cb) {
    const raw = `${cb.error} ${cb.errorCode} ${cb.errorDescription}`.toLowerCase();
    if (
      raw.includes("signup_disabled") ||
      raw.includes("signups not allowed") ||
      raw.includes("user not found") ||
      raw.includes("access_denied")
    ) {
      return "Tài khoản Google này chưa được cấp quyền truy cập hệ thống. Vui lòng liên hệ Quản trị viên để được cấp quyền.";
    }
    return cb.errorDescription || "Đăng nhập Google không thành công. Vui lòng thử lại.";
  }

  async function handleOAuthRedirectUrl(hrefStr) {
    const cb = parseOAuthCallbackParams(hrefStr);
    if (!cb.code && !cb.accessToken && !cb.error && !cb.errorCode) {
      return false;
    }

    cleanAuthUrlParams();

    if (cb.error || cb.errorCode) {
      showLoginScreen(mapOAuthErrorToVietnamese(cb), "error");
      return true;
    }

    showAuthPane("checking");
    const isRecovery = cb.type === "recovery";

    if (cb.code && supabaseClient) {
      const { data, error } = await supabaseClient.auth.exchangeCodeForSession(cb.code);
      if (error || !data?.session?.access_token) {
        showLoginScreen(
          error?.message?.toLowerCase().includes("signup")
            ? "Tài khoản Google này chưa được cấp quyền truy cập hệ thống. Vui lòng liên hệ Quản trị viên."
            : error?.message || "Không thể hoàn tất đăng nhập Google. Vui lòng thử lại.",
          "error"
        );
        return true;
      }
      await verifyAndEnterApp({
        accessToken: data.session.access_token,
        refreshToken: data.session.refresh_token || "",
        touchLogin: true,
        fromOAuth: true,
        isRecovery,
      });
      return true;
    }

    if (cb.accessToken) {
      await verifyAndEnterApp({
        accessToken: cb.accessToken,
        refreshToken: cb.refreshToken || "",
        touchLogin: true,
        fromOAuth: !isRecovery,
        isRecovery,
      });
      return true;
    }

    return false;
  }

  function getOAuthRedirectUrl() {
    if (clientPlatform === "mobile") {
      return "com.livetranslator.app://auth/callback";
    }
    if (clientPlatform === "desktop" && window.liveTranslatorDesktop?.openExternalAuth) {
      return `${window.location.origin}/auth/desktop-callback`;
    }
    return `${window.location.origin}/`;
  }

  async function startGoogleLogin() {
    if (!supabaseClient) {
      setAuthAlert("Chưa kết nối được dịch vụ xác thực Supabase.");
      return;
    }
    setAuthAlert("");
    if (els.googleBtn) {
      els.googleBtn.disabled = true;
      els.googleBtn.dataset.loading = "true";
    }
    try {
      const redirectTo = getOAuthRedirectUrl();
      // In Electron Desktop or Capacitor Native Mobile, open Google OAuth in the system browser
      // because Google blocks OAuth inside embedded WebViews.
      if (clientPlatform === "desktop" && window.liveTranslatorDesktop?.openExternalAuth) {
        const { data, error } = await supabaseClient.auth.signInWithOAuth({
          provider: "google",
          options: {
            redirectTo,
            skipBrowserRedirect: true,
            queryParams: { prompt: "select_account" },
          },
        });
        if (error || !data?.url) {
          throw new Error(error?.message || "Không khởi tạo được đăng nhập Google.");
        }
        await window.liveTranslatorDesktop.openExternalAuth(data.url);
        setAuthAlert(
          "Trình duyệt đã mở để đăng nhập Google. Sau khi chọn tài khoản, ứng dụng sẽ tự động quay lại.",
          "info"
        );
        return;
      }

      if (clientPlatform === "mobile") {
        const { data, error } = await supabaseClient.auth.signInWithOAuth({
          provider: "google",
          options: {
            redirectTo,
            skipBrowserRedirect: true,
            queryParams: { prompt: "select_account" },
          },
        });
        if (error || !data?.url) {
          throw new Error(error?.message || "Không khởi tạo được đăng nhập Google.");
        }
        window.open(data.url, "_system");
        setAuthAlert("Đã mở trình duyệt hệ thống để đăng nhập Google.", "info");
        return;
      }

      const { error } = await supabaseClient.auth.signInWithOAuth({
        provider: "google",
        options: {
          redirectTo,
          queryParams: { prompt: "select_account" },
        },
      });
      if (error) {
        throw error;
      }
    } catch (err) {
      setAuthAlert(err?.message || "Không thể kết nối đăng nhập Google.");
    } finally {
      if (els.googleBtn) {
        els.googleBtn.disabled = false;
        delete els.googleBtn.dataset.loading;
      }
    }
  }

  function bindUiEvents() {
    if (els.togglePwBtn && els.passwordInput) {
      els.togglePwBtn.addEventListener("click", () => {
        const isPw = els.passwordInput.type === "password";
        els.passwordInput.type = isPw ? "text" : "password";
        els.togglePwBtn.setAttribute("aria-pressed", String(isPw));
      });
    }

    if (els.loginForm) {
      els.loginForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        setAuthAlert("");
        const email = (els.emailInput?.value || "").trim();
        const password = els.passwordInput?.value || "";
        if (!email || !password) {
          setAuthAlert("Vui lòng nhập đầy đủ email và mật khẩu.");
          return;
        }
        if (els.loginSubmitBtn) els.loginSubmitBtn.disabled = true;
        try {
          const resp = await rawFetch("/api/auth/login", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Client-Platform": clientPlatform,
            },
            body: JSON.stringify({ email, password }),
          });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok || !data.ok) {
            setAuthAlert(data.detail || "Đăng nhập không thành công.");
            return;
          }
          currentSession = {
            accessToken: data.accessToken,
            refreshToken: data.refreshToken || "",
            expiresAt: data.expiresAt || null,
            user: data.user,
          };
          currentUser = data.user;
          saveStoredSession(currentSession);
          syncUserChrome();
          if (els.passwordInput) els.passwordInput.value = "";
          hideLoginScreen();
          markReady();
          notifyAuthListeners("login");
          startKbRealtimeAndCheck();
        } catch {
          setAuthAlert("Không thể kết nối máy chủ. Vui lòng kiểm tra kết nối mạng.");
        } finally {
          if (els.loginSubmitBtn) els.loginSubmitBtn.disabled = false;
        }
      });
    }

    if (els.googleBtn) {
      els.googleBtn.addEventListener("click", () => startGoogleLogin());
    }

    if (els.forgotLinkBtn) {
      els.forgotLinkBtn.addEventListener("click", () => {
        setAuthAlert("");
        if (els.forgotEmailInput && els.emailInput?.value) {
          els.forgotEmailInput.value = els.emailInput.value.trim();
        }
        showAuthPane("forgot");
        setTimeout(() => els.forgotEmailInput?.focus(), 40);
      });
    }

    if (els.forgotBackBtn) {
      els.forgotBackBtn.addEventListener("click", () => {
        setAuthAlert("");
        showAuthPane("login");
      });
    }

    if (els.forgotForm) {
      els.forgotForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        setAuthAlert("");
        const email = (els.forgotEmailInput?.value || "").trim();
        if (!email) {
          setAuthAlert("Vui lòng nhập địa chỉ email tài khoản.");
          return;
        }
        if (els.forgotSubmitBtn) els.forgotSubmitBtn.disabled = true;
        try {
          const resp = await rawFetch("/api/auth/forgot-password", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Client-Platform": clientPlatform,
            },
            body: JSON.stringify({ email, redirectTo: getOAuthRedirectUrl() }),
          });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok || !data.ok) {
            setAuthAlert(data.detail || "Không thể gửi yêu cầu đặt lại mật khẩu.", "error");
            return;
          }
          setAuthAlert(data.message || "Đã gửi liên kết đặt lại mật khẩu tới email của bạn.", "success");
        } catch {
          setAuthAlert("Không thể kết nối máy chủ.");
        } finally {
          if (els.forgotSubmitBtn) els.forgotSubmitBtn.disabled = false;
        }
      });
    }

    if (els.recoveryForm) {
      els.recoveryForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        setAuthAlert("");
        const pw1 = els.recoveryPw1?.value || "";
        const pw2 = els.recoveryPw2?.value || "";
        if (pw1.length < 6) {
          setAuthAlert("Mật khẩu mới phải có ít nhất 6 ký tự.");
          return;
        }
        if (pw1 !== pw2) {
          setAuthAlert("Hai lần nhập mật khẩu chưa khớp nhau.");
          return;
        }
        if (els.recoverySubmitBtn) els.recoverySubmitBtn.disabled = true;
        try {
          const resp = await window.fetch("/api/auth/change-password", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              newPassword: pw1,
              refreshToken: currentSession?.refreshToken || "",
            }),
          });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok || !data.ok) {
            setAuthAlert(data.detail || "Không thể cập nhật mật khẩu mới.");
            return;
          }
          if (els.recoveryPw1) els.recoveryPw1.value = "";
          if (els.recoveryPw2) els.recoveryPw2.value = "";
          hideLoginScreen();
          markReady();
          notifyAuthListeners("login");
          startKbRealtimeAndCheck();
        } catch {
          setAuthAlert("Lỗi kết nối khi đổi mật khẩu.");
        } finally {
          if (els.recoverySubmitBtn) els.recoverySubmitBtn.disabled = false;
        }
      });
    }

    // Sidebar account actions
    if (els.footerMenuLogoutBtn) {
      els.footerMenuLogoutBtn.addEventListener("click", () => {
        document.getElementById("sidebarMenuPopover")?.classList.add("hidden");
        logout();
      });
    }

    // Personal Change Password Modal
    const closeChangePw = () => {
      els.changePwBackdrop?.classList.add("hidden");
      if (els.changePwStatus) {
        els.changePwStatus.textContent = "";
        els.changePwStatus.className = "auth-modal-status";
      }
      if (els.changePwInput1) els.changePwInput1.value = "";
      if (els.changePwInput2) els.changePwInput2.value = "";
    };

    if (els.footerMenuChangePwBtn) {
      els.footerMenuChangePwBtn.addEventListener("click", () => {
        document.getElementById("sidebarMenuPopover")?.classList.add("hidden");
        openChangePasswordModal();
      });
    }
    els.changePwClose?.addEventListener("click", closeChangePw);
    els.changePwCancel?.addEventListener("click", closeChangePw);
    els.changePwBackdrop?.addEventListener("click", (e) => {
      if (e.target === els.changePwBackdrop) closeChangePw();
    });

    if (els.changePwForm) {
      els.changePwForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const pw1 = els.changePwInput1?.value || "";
        const pw2 = els.changePwInput2?.value || "";
        if (pw1.length < 6) {
          if (els.changePwStatus) {
            els.changePwStatus.textContent = "Mật khẩu mới cần ít nhất 6 ký tự.";
            els.changePwStatus.className = "auth-modal-status error";
          }
          return;
        }
        if (pw1 !== pw2) {
          if (els.changePwStatus) {
            els.changePwStatus.textContent = "Mật khẩu xác nhận không khớp.";
            els.changePwStatus.className = "auth-modal-status error";
          }
          return;
        }
        const submitBtn = els.changePwForm.querySelector('button[type="submit"]');
        if (submitBtn) submitBtn.disabled = true;
        try {
          const resp = await window.fetch("/api/auth/change-password", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              newPassword: pw1,
              refreshToken: currentSession?.refreshToken || "",
            }),
          });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok || !data.ok) {
            if (els.changePwStatus) {
              els.changePwStatus.textContent = data.detail || "Không thể đổi mật khẩu.";
              els.changePwStatus.className = "auth-modal-status error";
            }
            return;
          }
          if (els.changePwStatus) {
            els.changePwStatus.textContent = "Đã đổi mật khẩu thành công!";
            els.changePwStatus.className = "auth-modal-status ok";
          }
          setTimeout(closeChangePw, 900);
        } catch {
          if (els.changePwStatus) {
            els.changePwStatus.textContent = "Lỗi kết nối máy chủ.";
            els.changePwStatus.className = "auth-modal-status error";
          }
        } finally {
          if (submitBtn) submitBtn.disabled = false;
        }
      });
    }

    // Listen for Electron Desktop external OAuth callback URL
    if (window.liveTranslatorDesktop?.onAuthCallback) {
      window.liveTranslatorDesktop.onAuthCallback((callbackUrl) => {
        if (callbackUrl) handleOAuthRedirectUrl(callbackUrl);
      });
    }

    // Listen for Capacitor Mobile deep link callback (com.livetranslator.app://auth/callback)
    if (clientPlatform === "mobile" && window.Capacitor?.Plugins?.App?.addListener) {
      window.Capacitor.Plugins.App.addListener("appUrlOpen", (event) => {
        if (event?.url && event.url.includes("auth/callback")) {
          handleOAuthRedirectUrl(event.url);
        }
      });
    }
  }

  function openChangePasswordModal() {
    if (!els.changePwBackdrop) return;
    if (els.changePwStatus) {
      els.changePwStatus.textContent = "";
      els.changePwStatus.className = "auth-modal-status";
    }
    els.changePwBackdrop.classList.remove("hidden");
    setTimeout(() => els.changePwInput1?.focus(), 40);
  }

  async function bootstrapAuth() {
    bindDomElements();
    bindUiEvents();

    // Show checking state briefly until config & session are verified
    document.body.classList.add("auth-locked");
    els.overlay?.classList.remove("hidden");
    showAuthPane("checking");

    try {
      const cfgResp = await rawFetch("/api/auth/config", {
        headers: { "X-Client-Platform": clientPlatform },
      });
      const cfg = await cfgResp.json().catch(() => ({ enabled: false }));
      authEnabled = Boolean(cfg.enabled);
      if (cfg.adminPortalUrl) adminPortalUrl = cfg.adminPortalUrl;

      if (!authEnabled) {
        syncUserChrome();
        hideLoginScreen();
        markReady();
        notifyAuthListeners("ready");
        return;
      }

      if (window.supabase && typeof window.supabase.createClient === "function" && cfg.supabaseUrl && cfg.supabaseAnonKey) {
        supabaseClient = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
          auth: {
            flowType: "pkce",
            detectSessionInUrl: false,
            persistSession: true,
            autoRefreshToken: false,
          },
        });
      }

      // 1. Check if returning from Google OAuth or Password Recovery link
      const handledOAuth = await handleOAuthRedirectUrl(window.location.href);
      if (handledOAuth) return;

      // 2. Check existing saved session in localStorage
      if (currentSession?.accessToken || currentSession?.refreshToken) {
        const ok = await verifyAndEnterApp({
          accessToken: currentSession.accessToken,
          refreshToken: currentSession.refreshToken,
          touchLogin: false,
          fromOAuth: false,
        });
        if (ok) return;
        return;
      }

      // 3. No active session -> show clean Login screen
      syncUserChrome();
      showLoginScreen("");
    } catch (err) {
      console.error("[Auth Bootstrap] failed:", err);
      showLoginScreen("Không thể kết nối máy chủ xác thực. Vui lòng thử tải lại trang.");
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrapAuth, { once: true });
  } else {
    bootstrapAuth();
  }

  window.LiveTranslatorAuth = {
    ready: readyPromise,
    platform: clientPlatform,
    isEnabled: () => authEnabled,
    isAuthenticated: () => !authEnabled || Boolean(currentUser),
    isAdmin: () => !authEnabled || currentUser?.role === "admin",
    getAdminPortalUrl: () => adminPortalUrl,
    getUser: () => currentUser,
    getAccessToken: () => currentSession?.accessToken || "",
    logout,
    openChangePasswordModal,
    syncKnowledgeNow,
    getActiveBranch,
    setActiveBranch,
    getAvailableBranches,
    onAuthChange: (fn) => {
      authListeners.add(fn);
      return () => authListeners.delete(fn);
    },
  };
})();
