/**
 * GuestConnectController: Minimalist 1-step "Kết nối" bridge inside the main
 * Host app. Auto-creates a local room, renders a QR code + copyable link, and
 * streams Host <-> Guest turns live to the existing minimal Guest screen
 * (`/dual#room=...&guest=...`) using the main screen's language/model/voice settings.
 */

const ORIGIN_STORAGE_KEY = "live-translator.connect.origin";

export class GuestConnectController {
  constructor(callbacks = {}) {
    this.getSettings = callbacks.getSettings || (() => ({
      staff: "vi",
      guest: "en",
      mode: "conversation",
    }));
    this.onGuestAudio = callbacks.onGuestAudio || null;

    this.credentials = null;
    this.socket = null;
    this.reconnectTimer = null;
    this.qrObjectUrl = null;
    this.roomState = { hostConnected: false, guestConnected: false, guestReady: false, active: false };
    this._initializing = null;

    this._grabDom();
    this._bindEvents();
  }

  _grabDom() {
    this.statusDot = document.getElementById("connectStatusDot");
    this.statusText = document.getElementById("connectStatusText");
    this.qrImg = document.getElementById("connectQrImg");
    this.qrPlaceholder = document.getElementById("connectQrPlaceholder");
    this.linkInput = document.getElementById("connectLinkInput");
    this.copyBtn = document.getElementById("connectCopyBtn");
    this.refreshBtn = document.getElementById("connectRefreshBtn");
    this.previewLink = document.getElementById("connectPreviewLink");
    this.originToggle = document.getElementById("connectOriginToggle");
    this.originBody = document.getElementById("connectOriginBody");
    this.originInput = document.getElementById("connectOriginInput");
    this.originApplyBtn = document.getElementById("connectOriginApplyBtn");
    this.noticeEl = document.getElementById("connectNotice");
    this.menuBadge = document.getElementById("connectMenuBadge");
  }

  _bindEvents() {
    if (this.originInput) {
      this.originInput.value = localStorage.getItem(ORIGIN_STORAGE_KEY) || location.origin;
    }

    if (this.copyBtn) {
      this.copyBtn.addEventListener("click", async () => {
        const link = this.linkInput?.value || "";
        if (!link) return;
        try {
          await navigator.clipboard.writeText(link);
          this._flashCopy("Đã sao chép");
        } catch {
          this.linkInput.select();
          this._flashCopy("Hãy nhấn Ctrl+C");
        }
      });
    }

    if (this.refreshBtn) {
      this.refreshBtn.addEventListener("click", () => {
        this.recreateRoom();
      });
    }

    if (this.originToggle && this.originBody) {
      this.originToggle.addEventListener("click", () => {
        const open = this.originBody.classList.contains("hidden");
        this.originBody.classList.toggle("hidden", !open);
        this.originToggle.setAttribute("aria-expanded", String(open));
      });
    }

    if (this.originApplyBtn) {
      this.originApplyBtn.addEventListener("click", () => {
        this._regenerateInvite();
      });
    }

    window.addEventListener("pagehide", () => {
      this._closeSocket(false);
    });
  }

  _flashCopy(label) {
    if (!this.copyBtn) return;
    const orig = "Sao chép link";
    this.copyBtn.textContent = label;
    clearTimeout(this._copyTimer);
    this._copyTimer = setTimeout(() => {
      this.copyBtn.textContent = orig;
    }, 2000);
  }

  _setNotice(msg) {
    if (!this.noticeEl) return;
    this.noticeEl.textContent = msg || "";
    this.noticeEl.classList.toggle("hidden", !msg);
  }

  _wsBase() {
    return (location.protocol === "https:" ? "wss://" : "ws://") + location.host;
  }

  _send(data) {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(data instanceof ArrayBuffer ? data : JSON.stringify(data));
    }
  }

  async ensureReady() {
    if (this.credentials && this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.publishSettings();
      return;
    }
    if (this._initializing) return this._initializing;

    this._initializing = (async () => {
      try {
        this._setNotice("");
        this._paintStatus();
        if (!this.credentials) {
          const resp = await fetch("/api/dual/rooms", { method: "POST" });
          if (!resp.ok) throw new Error("Không thể khởi tạo phiên kết nối.");
          const data = await resp.json();
          this.credentials = {
            room: data.room,
            hostToken: data.hostToken,
            guestToken: data.guestToken,
          };
        }
        this._connectSocket();
        await this._regenerateInvite();
      } catch (err) {
        this._setNotice(err.message || "Lỗi khởi tạo kết nối.");
      } finally {
        this._initializing = null;
        this._paintStatus();
      }
    })();
    return this._initializing;
  }

  async recreateRoom() {
    this._closeSocket(true);
    this.credentials = null;
    this.roomState = { hostConnected: false, guestConnected: false, guestReady: false, active: false };
    this._paintStatus();
    await this.ensureReady();
  }

  _closeSocket(sendClose) {
    clearTimeout(this.reconnectTimer);
    if (this.socket) {
      if (sendClose && this.socket.readyState === WebSocket.OPEN) {
        try { this.socket.send(JSON.stringify({ type: "close" })); } catch {}
      }
      this.socket.onopen = null;
      this.socket.onmessage = null;
      this.socket.onclose = null;
      this.socket.close();
      this.socket = null;
    }
  }

  _connectSocket() {
    if (!this.credentials) return;
    this._closeSocket(false);
    const ws = new WebSocket(`${this._wsBase()}/ws/dual/${encodeURIComponent(this.credentials.room)}`);
    ws.binaryType = "arraybuffer";
    this.socket = ws;

    ws.onopen = () => {
      ws.send(JSON.stringify({ role: "host", token: this.credentials.hostToken }));
      this.publishSettings();
      this._paintStatus();
    };

    ws.onmessage = (event) => {
      if (ws !== this.socket) return;
      if (event.data instanceof ArrayBuffer) {
        if (this.onGuestAudio) this.onGuestAudio(event.data);
        return;
      }
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.type === "state") {
        const wasReady = this.roomState.guestReady;
        this.roomState = msg;
        if (!wasReady && msg.guestConnected && msg.guestReady && !msg.active) {
          this._send({ type: "start" });
        }
        this._paintStatus();
      } else if (msg.type === "closed") {
        this.credentials = null;
        this.roomState = { hostConnected: false, guestConnected: false, guestReady: false, active: false };
        this._paintStatus();
      }
    };

    ws.onclose = () => {
      if (ws !== this.socket) return;
      this.roomState = { hostConnected: false, guestConnected: false, guestReady: false, active: false };
      this._paintStatus();
      if (this.credentials) {
        this.reconnectTimer = setTimeout(() => this._connectSocket(), 2000);
      }
    };
  }

  async _regenerateInvite() {
    if (!this.credentials) return;
    try {
      const rawOrigin = (this.originInput?.value || location.origin).trim();
      const base = new URL(rawOrigin);
      if (!["https:", "http:"].includes(base.protocol)) {
        throw new Error("Địa chỉ phải bắt đầu bằng https:// hoặc http://");
      }
      localStorage.setItem(ORIGIN_STORAGE_KEY, base.origin);
      const link = new URL("/dual", base.origin);
      link.hash = new URLSearchParams({
        room: this.credentials.room,
        guest: this.credentials.guestToken,
      });

      if (this.linkInput) this.linkInput.value = link.href;
      if (this.previewLink) {
        this.previewLink.href = link.href;
        this.previewLink.classList.remove("hidden");
      }

      if (base.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)) {
        this._setNotice("Lưu ý: Điện thoại xem phụ đề bình thường qua Wi-Fi, nhưng thu âm micro trên điện thoại cần địa chỉ HTTPS.");
      } else {
        this._setNotice("");
      }

      const resp = await fetch("/api/dual/qr", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: link.href }),
      });
      if (!resp.ok) throw new Error("Không tạo được mã QR; bạn vẫn có thể sao chép link bên dưới.");
      if (this.qrObjectUrl) URL.revokeObjectURL(this.qrObjectUrl);
      this.qrObjectUrl = URL.createObjectURL(await resp.blob());
      if (this.qrImg) {
        this.qrImg.src = this.qrObjectUrl;
        this.qrImg.hidden = false;
      }
      if (this.qrPlaceholder) this.qrPlaceholder.hidden = true;
    } catch (err) {
      this._setNotice(err.message || "Địa chỉ không hợp lệ.");
    }
  }

  _paintStatus() {
    const connected = Boolean(this.roomState.guestConnected);
    const hostUp = Boolean(this.roomState.hostConnected);

    if (this.statusDot) {
      this.statusDot.classList.toggle("is-connected", connected);
      this.statusDot.classList.toggle("is-waiting", hostUp && !connected);
    }
    if (this.statusText) {
      if (connected) {
        this.statusText.textContent = this.roomState.guestReady
          ? "Đã kết nối màn hình khách (âm thanh sẵn sàng)"
          : "Đã kết nối màn hình khách";
      } else if (hostUp) {
        this.statusText.textContent = "Sẵn sàng — chờ khách quét mã QR hoặc mở link";
      } else {
        this.statusText.textContent = "Đang khởi tạo mã kết nối…";
      }
    }
    if (this.menuBadge) {
      this.menuBadge.classList.toggle("hidden", !connected);
    }
  }

  publishSettings() {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    const s = this.getSettings();
    this._send({
      type: "settings",
      settings: {
        staff: s.staff || "vi",
        guest: s.guest || "en",
        mode: s.mode || "conversation",
        ...(s.detected ? { detected: s.detected } : {}),
      },
    });
  }

  publishDetectedGuestLang(code) {
    if (!code || !this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    this._send({ type: "detected", language: code });
  }

  publishTurn(msg) {
    if (!msg || !this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    if (!this.roomState.guestConnected) return;
    const role = msg.speaker === "staff" ? "host" : "guest";
    this._send({
      type: "caption",
      item: {
        id: msg.id,
        role,
        input: msg.originalText || "",
        output: msg.translatedText || "",
        timestamp: msg.timestamp || Date.now(),
        status: msg.status || "completed",
      },
    });
  }

  publishClear() {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    this._send({ type: "clearCaptions" });
  }
}
