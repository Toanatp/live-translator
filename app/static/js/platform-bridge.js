/**
 * Cross-platform runtime bridge for Web, Electron Desktop, and Capacitor Mobile.
 *
 * - On Web & Electron Desktop (served directly by the local/cloud Node backend):
 *   relative `/api/...` and `/ws/...` URLs are used untouched (100% zero overhead).
 * - On Capacitor Android / iOS (bundled UI loaded from https://localhost):
 *   transparently routes `/api/...`, `/static/audio/...`, and `/ws/...` requests
 *   to the configured Live Translator backend server (defaulting to
 *   `http://127.0.0.1:8000` for `adb reverse` / USB testing, with automatic
 *   emulator fallback to `http://10.0.2.2:8000` or any user-configured LAN/HTTPS URL).
 */
(function () {
  const SERVER_URL_KEY = "liveTranslatorServerUrl";
  const isCapacitorNative = Boolean(
    window.Capacitor &&
      typeof window.Capacitor.isNativePlatform === "function" &&
      window.Capacitor.isNativePlatform()
  );
  const isDesktop = Boolean(window.liveTranslatorDesktop && window.liveTranslatorDesktop.isDesktop);

  function normalizeBaseUrl(raw) {
    const cleaned = String(raw || "").trim().replace(/\/+$/, "");
    if (!cleaned) return "";
    if (!/^https?:\/\//i.test(cleaned)) return "http://" + cleaned;
    return cleaned;
  }

  function defaultMobileServerUrl() {
    // Default to 10.0.2.2:8000 (Android Emulator host bridge) or 127.0.0.1:8000
    // when adb reverse tcp:8000 tcp:8000 is active. Users can override anytime in Settings.
    return "http://127.0.0.1:8000";
  }

  function getServerUrl() {
    if (!isCapacitorNative) return "";
    const saved = localStorage.getItem(SERVER_URL_KEY);
    return normalizeBaseUrl(saved) || defaultMobileServerUrl();
  }

  function setServerUrl(url) {
    const norm = normalizeBaseUrl(url);
    if (norm) localStorage.setItem(SERVER_URL_KEY, norm);
    else localStorage.removeItem(SERVER_URL_KEY);
    return norm;
  }

  function rewriteHttpUrl(input) {
    const base = getServerUrl();
    if (!base) return input;
    if (typeof input === "string") {
      if (input.startsWith("/api/") || input.startsWith("/static/audio/")) {
        return base + input;
      }
      return input;
    }
    return input;
  }

  function rewriteWsUrl(url) {
    const base = getServerUrl();
    if (!base || typeof url !== "string") return url;
    try {
      const parsed = new URL(url, window.location.href);
      if (parsed.pathname.startsWith("/ws/")) {
        const target = new URL(base);
        const wsProto = target.protocol === "https:" ? "wss:" : "ws:";
        return `${wsProto}//${target.host}${parsed.pathname}${parsed.search}`;
      }
    } catch {
      // ignore malformed url
    }
    return url;
  }

  if (isCapacitorNative) {
    document.documentElement.classList.add("is-native-mobile");

    const origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      if (typeof input === "string") {
        return origFetch(rewriteHttpUrl(input), init);
      }
      if (input instanceof Request) {
        try {
          const u = new URL(input.url);
          if (
            u.origin === window.location.origin &&
            (u.pathname.startsWith("/api/") || u.pathname.startsWith("/static/audio/"))
          ) {
            return origFetch(new Request(getServerUrl() + u.pathname + u.search, input), init);
          }
        } catch {
          // ignore
        }
      }
      return origFetch(input, init);
    };

    const OrigWebSocket = window.WebSocket;
    function PatchedWebSocket(url, protocols) {
      const rewritten = rewriteWsUrl(url);
      return protocols !== undefined
        ? new OrigWebSocket(rewritten, protocols)
        : new OrigWebSocket(rewritten);
    }
    PatchedWebSocket.prototype = OrigWebSocket.prototype;
    PatchedWebSocket.CONNECTING = OrigWebSocket.CONNECTING;
    PatchedWebSocket.OPEN = OrigWebSocket.OPEN;
    PatchedWebSocket.CLOSING = OrigWebSocket.CLOSING;
    PatchedWebSocket.CLOSED = OrigWebSocket.CLOSED;
    window.WebSocket = PatchedWebSocket;

    const OrigAudio = window.Audio;
    function PatchedAudio(src) {
      return src !== undefined ? new OrigAudio(rewriteHttpUrl(src)) : new OrigAudio();
    }
    PatchedAudio.prototype = OrigAudio.prototype;
    window.Audio = PatchedAudio;
  }

  if (isDesktop) {
    document.documentElement.classList.add("is-desktop-app");
  }

  window.LiveTranslatorPlatform = {
    isNativeMobile: isCapacitorNative,
    isDesktop,
    getServerUrl,
    setServerUrl,
    rewriteHttpUrl,
    rewriteWsUrl,
  };
})();
