/**
 * Shared Conversation UI architecture for Single Device (Host) and Dual Device
 * (Host & Guest):
 *  - ConversationStore: single message per spoken turn (id/turnId, speaker,
 *    originalText, translatedText, status, timestamp, audioChunks)
 *  - detectTurnSpeaker: conservative role inference for Single Device
 *  - localizeGuestUi: guest-language UI labels ("You", "Staff", etc.)
 *  - renderConversationMessage: unified Messenger + Gemini Live card renderer
 *  - SmartAutoScroller: sticky bottom scroll with jump-to-latest button
 *  - playTurnAudio: 24kHz PCM replay with speechSynthesis fallback
 */

import { applySinkId } from "./audio-player.js";

const MAX_MESSAGES = 80;
const MAX_AUDIO_CACHE_TURNS = 30;

const VI_UNIQUE_RE = /[ăâđêôơưĂÂĐÊÔƠƯ\u1ea0-\u1ef9]/;
const VI_WORDS = new Set([
  "anh", "chị", "em", "dạ", "vâng", "không", "được", "của", "này", "thì",
  "là", "có", "cho", "máy", "màn", "hình", "giá", "bảo", "hành", "nhé", "ạ",
  "tôi", "bạn", "mình", "bên", "xin", "chào", "cảm", "ơn",
]);
const SCRIPT_PATTERNS = {
  ko: /[\uac00-\ud7af\u3130-\u318f]/,
  ja: /[\u3040-\u309f\u30a0-\u30ff]/,
  zh: /[\u4e00-\u9fff]/,
  ru: /[\u0400-\u04ff]/,
  uk: /[\u0400-\u04ff]/,
  th: /[\u0e00-\u0e7f]/,
  lo: /[\u0e80-\u0eff]/,
  km: /[\u1780-\u17ff]/,
  my: /[\u1000-\u109f]/,
  el: /[\u0370-\u03ff]/,
  iw: /[\u0590-\u05ff]/,
  he: /[\u0590-\u05ff]/,
  ar: /[\u0600-\u06ff]/,
  hi: /[\u0900-\u097f]/,
};
const LATIN_WORD_RE = /[A-Za-z]{2,}/g;

function matchesLanguageHeuristic(text, langCode) {
  if (!text || !langCode || langCode === "auto") return false;
  const code = langCode.toLowerCase().split("-")[0];
  if (code === "vi") {
    const uniqueMatches = text.match(/[ăâđêôơưĂÂĐÊÔƠƯ\u1ea0-\u1ef9]/g);
    if (uniqueMatches && uniqueMatches.length >= 2) return true;
    const words = text.toLowerCase().replace(/[^\p{L}\s]/gu, " ").split(/\s+/).filter(Boolean);
    if (!words.length) return false;
    const hits = words.filter((w) => VI_WORDS.has(w)).length;
    if (VI_UNIQUE_RE.test(text) && hits >= 1) return true;
    return hits >= 2 && hits / words.length >= 0.35;
  }
  if (code === "ja") {
    return SCRIPT_PATTERNS.ja.test(text);
  }
  if (code === "zh") {
    return SCRIPT_PATTERNS.zh.test(text) && !SCRIPT_PATTERNS.ja.test(text);
  }
  if (SCRIPT_PATTERNS[code]) {
    return SCRIPT_PATTERNS[code].test(text);
  }
  return false;
}

/**
 * Conservative speaker role inference for Single Device mode.
 * Returns "staff" | "guest" | "unknown".
 * Never guesses when two Latin languages cannot be distinguished reliably.
 */
export function detectTurnSpeaker({
  originalText = "",
  translatedText = "",
  staffLang = "vi",
  guestLang = "en",
  mode = "conversation",
}) {
  if (mode === "simul") {
    // One-way simultaneous translation translates incoming foreign speech into target.
    return "guest";
  }
  const orig = (originalText || "").trim();
  const trans = (translatedText || "").trim();
  if (!orig && !trans) return "unknown";

  const staffBase = (staffLang || "").toLowerCase().split("-")[0];
  const guestBase = (guestLang || "").toLowerCase().split("-")[0];

  const origIsStaff = matchesLanguageHeuristic(orig, staffBase);
  const transIsStaff = matchesLanguageHeuristic(trans, staffBase);
  const origIsGuest = guestBase && guestBase !== "auto" && matchesLanguageHeuristic(orig, guestBase);
  const transIsGuest = guestBase && guestBase !== "auto" && matchesLanguageHeuristic(trans, guestBase);

  if (origIsStaff && !transIsStaff) return "staff";
  if (transIsStaff && !origIsStaff) return "guest";
  if (origIsGuest && !transIsGuest) return "guest";
  if (transIsGuest && !origIsGuest) return "staff";

  // Non-Latin staff (e.g. vi/ja/ko/zh/th/ru) vs Latin guest (e.g. en/fr/de/es/auto):
  // If staff language has an unambiguous heuristic and originalText has Latin words
  // without staff script while translatedText hasn't arrived yet (or is staff script).
  const staffHasScript = staffBase === "vi" || Boolean(SCRIPT_PATTERNS[staffBase]);
  if (staffHasScript && !origIsStaff && orig) {
    const latinWords = orig.match(LATIN_WORD_RE) || [];
    if (latinWords.length >= 2) return "guest";
    // Any other non-staff script (e.g. Russian/Korean/Chinese guest speaking to VI staff)
    for (const [code, re] of Object.entries(SCRIPT_PATTERNS)) {
      if (code !== staffBase && re.test(orig)) return "guest";
    }
  }

  return "unknown";
}

/**
 * Localized labels for the minimal Guest screen (Dual Device).
 */
const GUEST_I18N = {
  en: {
    you: "You",
    staff: "Staff",
    translating: "Translating…",
    tapToStart: "Tap to start",
    connecting: "Connecting…",
    ready: "Ready",
    listening: "Listening…",
    speaking: "Speaking…",
    heroTitle: "Talk to us",
    heroSubtitle: "We’ll translate instantly for both of us",
    emptyHint: "Your conversation will appear here",
  },
  vi: {
    you: "Bạn",
    staff: "Nhân viên",
    translating: "Đang dịch…",
    tapToStart: "Chạm để bắt đầu",
    connecting: "Đang kết nối…",
    ready: "Sẵn sàng",
    listening: "Đang lắng nghe…",
    speaking: "Đang nói…",
    heroTitle: "Trò chuyện cùng chúng tôi",
    heroSubtitle: "Chúng tôi sẽ phiên dịch trực tiếp cho cả hai bên",
    emptyHint: "Nội dung hội thoại sẽ hiển thị tại đây",
  },
  ja: {
    you: "あなた",
    staff: "スタッフ",
    translating: "翻訳中…",
    tapToStart: "タップして開始",
    connecting: "接続中…",
    ready: "準備完了",
    listening: "聞き取り中…",
    speaking: "話し中…",
    heroTitle: "話しかけてください",
    heroSubtitle: "リアルタイムで通訳します",
    emptyHint: "会話がここに表示されます",
  },
  ko: {
    you: "나",
    staff: "직원",
    translating: "번역 중…",
    tapToStart: "탭하여 시작",
    connecting: "연결 중…",
    ready: "준비 완료",
    listening: "듣는 중…",
    speaking: "말하는 중…",
    heroTitle: "말씀해 주세요",
    heroSubtitle: "실시간으로 통역해 드립니다",
    emptyHint: "대화가 여기에 표시됩니다",
  },
  zh: {
    you: "您",
    staff: "工作人员",
    translating: "正在翻译…",
    tapToStart: "点击开始",
    connecting: "正在连接…",
    ready: "已就绪",
    listening: "正在聆听…",
    speaking: "正在说话…",
    heroTitle: "请直接对话",
    heroSubtitle: "我们将为您实时双向翻译",
    emptyHint: "对话内容将显示在这里",
  },
  ru: {
    you: "Вы",
    staff: "Сотрудник",
    translating: "Перевод…",
    tapToStart: "Нажмите, чтобы начать",
    connecting: "Подключение…",
    ready: "Готово",
    listening: "Слушаю…",
    speaking: "Говорите…",
    heroTitle: "Поговорите с нами",
    heroSubtitle: "Мы переведём разговор в реальном времени",
    emptyHint: "Здесь появится ваш диалог",
  },
  fr: {
    you: "Vous",
    staff: "Personnel",
    translating: "Traduction…",
    tapToStart: "Appuyez pour commencer",
    connecting: "Connexion…",
    ready: "Prêt",
    listening: "Écoute…",
    speaking: "Parole…",
    heroTitle: "Parlez-nous",
    heroSubtitle: "Nous traduirons instantanément pour nous deux",
    emptyHint: "Votre conversation apparaîtra ici",
  },
  de: {
    you: "Sie",
    staff: "Mitarbeiter",
    translating: "Übersetzung…",
    tapToStart: "Zum Starten tippen",
    connecting: "Verbinden…",
    ready: "Bereit",
    listening: "Hört zu…",
    speaking: "Spricht…",
    heroTitle: "Sprechen Sie mit uns",
    heroSubtitle: "Wir übersetzen sofort für uns beide",
    emptyHint: "Ihr Gespräch erscheint hier",
  },
  es: {
    you: "Tú",
    staff: "Personal",
    translating: "Traduciendo…",
    tapToStart: "Toca para empezar",
    connecting: "Conectando…",
    ready: "Listo",
    listening: "Escuchando…",
    speaking: "Hablando…",
    heroTitle: "Habla con nosotros",
    heroSubtitle: "Traduciremos al instante para ambos",
    emptyHint: "Tu conversación aparecerá aquí",
  },
  th: {
    you: "คุณ",
    staff: "พนักงาน",
    translating: "กำลังแปล…",
    tapToStart: "แตะเพื่อเริ่ม",
    connecting: "กำลังเชื่อมต่อ…",
    ready: "พร้อมแล้ว",
    listening: "กำลังฟัง…",
    speaking: "กำลังพูด…",
    heroTitle: "พูดคุยกับเรา",
    heroSubtitle: "เราแปลภาษาให้แบบเรียลไทม์",
    emptyHint: "บทสนทนาจะแสดงที่นี่",
  },
};

export function localizeGuestUi(langCode) {
  const base = (langCode || "en").toLowerCase().split("-")[0];
  return GUEST_I18N[base] || GUEST_I18N.en;
}

export function formatTime(ts) {
  const d = new Date(ts || Date.now());
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function shortLangBadge(code) {
  if (!code || code === "auto") return "AUTO";
  return code.split("-")[0].toUpperCase();
}

/**
 * Store holding unique ConversationMessage items keyed by turn ID.
 */
export class ConversationStore {
  constructor() {
    this._map = new Map();
  }

  get(id) {
    return this._map.get(id) || null;
  }

  all() {
    return Array.from(this._map.values());
  }

  get size() {
    return this._map.size;
  }

  upsert(id, patch) {
    let msg = this._map.get(id);
    if (!msg) {
      msg = {
        id,
        turnId: patch.turnId || id,
        speaker: patch.speaker || "unknown",
        speakerManual: Boolean(patch.speakerManual),
        originalText: "",
        translatedText: "",
        sourceLanguage: patch.sourceLanguage || "",
        targetLanguage: patch.targetLanguage || "",
        timestamp: patch.timestamp || Date.now(),
        status: patch.status || "transcribing",
        isFinal: Boolean(patch.isFinal),
        audioChunks: [],
      };
      this._map.set(id, msg);
      if (this._map.size > MAX_MESSAGES) {
        const oldestKey = this._map.keys().next().value;
        this._map.delete(oldestKey);
      }
    }
    Object.assign(msg, patch);
    return msg;
  }

  appendAudio(id, pcmBuffer) {
    const msg = this._map.get(id);
    if (!msg || !pcmBuffer || !pcmBuffer.byteLength) return;
    msg.audioChunks.push(pcmBuffer.slice(0));
    // Trim cached audio on older messages to keep memory bounded.
    const items = Array.from(this._map.values());
    if (items.length > MAX_AUDIO_CACHE_TURNS) {
      for (let i = 0; i < items.length - MAX_AUDIO_CACHE_TURNS; i++) {
        items[i].audioChunks = [];
      }
    }
  }

  clear() {
    this._map.clear();
  }
}

const ICONS = {
  headset:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3"/></svg>',
  user:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M5 20a7 7 0 0 1 14 0"/></svg>',
  speaker:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4V5Z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>',
  soundWave:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 10v4m4-7v10m4-13v16m4-11v6m4-8v10m4-5v2"/></svg>',
};

/**
 * Create or update a ConversationMessage DOM element in place.
 *
 * Host layout (Section 2 & 3):
 *   - Staff (right, #EAF2FF, #2563EB): Primary = originalText (Staff lang),
 *     Secondary = translatedText (Guest lang) + replay button.
 *   - Guest (left, #F2EDFC, #8251D8): Primary = translatedText (Staff lang)
 *     + replay button, Secondary = originalText (Guest lang).
 *   - Unknown (left, neutral slate): allows 1-tap role toggle.
 *
 * Guest layout (Section 4):
 *   - Only displays Guest's own language:
 *     - Guest (right, #EAF2FF): localized "You · HH:MM", originalText only.
 *     - Staff (left, #F2EDFC): localized "Staff · HH:MM", translatedText only.
 */
export function renderConversationMessage(existingEl, msg, options = {}) {
  const {
    view = "host",
    guestLangCode = "en",
    staffLangCode = "vi",
    isPlaying = false,
    allowRoleToggle = false,
    onReplay = null,
    onToggleRole = null,
  } = options;

  let root = existingEl;
  if (!root) {
    root = document.createElement("article");
    root.dataset.msgId = msg.id;
  }

  if (view === "guest") {
    const i18n = localizeGuestUi(guestLangCode);
    const isGuestSelf = msg.speaker === "guest";
    const visibleText = isGuestSelf ? msg.originalText : msg.translatedText;
    const isTranslating = !isGuestSelf && !visibleText && msg.status !== "completed";

    root.className = `conv-turn ${isGuestSelf ? "is-right is-guest-self" : "is-left is-staff-remote"}${isPlaying ? " is-playing" : ""}`;
    root.dataset.status = msg.status || "completed";

    let meta = root.querySelector(".conv-meta");
    let card = root.querySelector(".conv-card");
    if (!meta || !card) {
      root.innerHTML = `
        <div class="conv-meta">
          <span class="conv-role-label"></span>
          <span class="conv-time"></span>
        </div>
        <div class="conv-card">
          <p class="conv-primary-text"></p>
        </div>
      `;
      meta = root.querySelector(".conv-meta");
      card = root.querySelector(".conv-card");
    }

    root.querySelector(".conv-role-label").textContent = isGuestSelf ? i18n.you : i18n.staff;
    root.querySelector(".conv-time").textContent = formatTime(msg.timestamp);
    const textEl = root.querySelector(".conv-primary-text");
    if (isTranslating) {
      textEl.innerHTML = `<span class="conv-translating-pill">${i18n.translating}</span>`;
    } else {
      textEl.textContent = visibleText || "";
    }
    return root;
  }

  // --- HOST VIEW ---
  const speaker = msg.speaker || "unknown";
  const isStaff = speaker === "staff";
  const isGuest = speaker === "guest";
  const alignClass = isStaff ? "is-right is-staff" : isGuest ? "is-left is-guest" : "is-left is-unknown";
  root.className = `conv-turn ${alignClass}${isPlaying ? " is-playing" : ""}`;
  root.dataset.status = msg.status || "completed";
  root.dataset.speaker = speaker;

  if (!root.querySelector(".conv-card")) {
    root.innerHTML = `
      <div class="conv-meta">
        <span class="conv-role-icon" aria-hidden="true"></span>
        <button type="button" class="conv-role-btn"></button>
        <span class="conv-time"></span>
      </div>
      <div class="conv-card">
        <div class="conv-primary-row">
          <p class="conv-primary-text"></p>
          <button type="button" class="conv-replay-btn conv-replay-primary" title="Phát lại bản dịch" aria-label="Phát lại bản dịch">${ICONS.speaker}</button>
        </div>
        <div class="conv-divider"></div>
        <div class="conv-secondary-section">
          <div class="conv-secondary-head">
            <span class="conv-secondary-tag"></span>
            <button type="button" class="conv-replay-btn conv-replay-secondary" title="Phát lại bản dịch" aria-label="Phát lại bản dịch">${ICONS.speaker}</button>
          </div>
          <p class="conv-secondary-text"></p>
        </div>
        <div class="conv-kb-sources" hidden></div>
      </div>
    `;

    const roleBtn = root.querySelector(".conv-role-btn");
    if (allowRoleToggle && onToggleRole) {
      roleBtn.addEventListener("click", () => onToggleRole(msg.id));
    }

    for (const btn of root.querySelectorAll(".conv-replay-btn")) {
      btn.addEventListener("click", () => {
        if (onReplay) onReplay(msg.id);
      });
    }
  }

  // Meta header
  const roleIconEl = root.querySelector(".conv-role-icon");
  const roleBtn = root.querySelector(".conv-role-btn");
  const timeEl = root.querySelector(".conv-time");

  roleIconEl.innerHTML = msg.aiAutoReply
    ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/></svg>'
    : isStaff
      ? ICONS.headset
      : ICONS.user;
  roleBtn.textContent = msg.aiAutoReply
    ? "Trợ lý AI · Bảo Hành One"
    : msg.aiSuggested
      ? "Nhân viên · Gợi ý AI"
      : isStaff
        ? "Nhân viên · Bạn"
        : isGuest
          ? "Khách hàng"
          : "Chưa rõ vai trò";
  root.classList.toggle("is-ai-reply", Boolean(msg.aiAutoReply));
  root.classList.toggle("is-ai-suggested", Boolean(msg.aiSuggested));
  roleBtn.disabled = !allowRoleToggle;
  roleBtn.title = allowRoleToggle ? "Nhấn để chuyển vai trò Nhân viên / Khách hàng" : "";
  timeEl.textContent = formatTime(msg.timestamp);

  // Content priority (Section 3): Host ALWAYS sees Staff language on top!
  const primaryTextEl = root.querySelector(".conv-primary-text");
  const secondarySection = root.querySelector(".conv-secondary-section");
  const dividerEl = root.querySelector(".conv-divider");
  const secondaryTagEl = root.querySelector(".conv-secondary-tag");
  const secondaryTextEl = root.querySelector(".conv-secondary-text");
  const primaryReplayBtn = root.querySelector(".conv-replay-primary");
  const secondaryReplayBtn = root.querySelector(".conv-replay-secondary");

  const guestTag = shortLangBadge(msg.sourceLanguage && msg.sourceLanguage !== staffLangCode ? msg.sourceLanguage : (msg.targetLanguage && msg.targetLanguage !== staffLangCode ? msg.targetLanguage : guestLangCode));
  const hasTranslation = Boolean((msg.translatedText || "").trim());
  const hasOriginal = Boolean((msg.originalText || "").trim());
  const isWaitingTranslation =
    !hasTranslation && msg.status === "translating";

  const canReplay = Boolean(
    hasTranslation || (msg.audioChunks && msg.audioChunks.length > 0)
  );
  const replayIcon = isPlaying ? ICONS.soundWave : ICONS.speaker;

  if (isStaff) {
    // Staff (or AI Auto-Reply): Top = originalText (Staff lang), Bottom = translatedText (Guest lang) + replay
    const staffPrimary = hasOriginal ? msg.originalText : (hasTranslation ? msg.translatedText : "…");
    primaryTextEl.textContent = staffPrimary;
    const hideSecondaryBecauseSame = !hasOriginal && hasTranslation;
    primaryReplayBtn.hidden = !(hideSecondaryBecauseSame && canReplay);
    if (hideSecondaryBecauseSame) {
      primaryReplayBtn.innerHTML = replayIcon;
      primaryReplayBtn.classList.toggle("is-playing", isPlaying);
    }

    const showSecondary = !hideSecondaryBecauseSame && (hasTranslation || isWaitingTranslation);
    dividerEl.hidden = !showSecondary;
    secondarySection.hidden = !showSecondary;
    secondaryTagEl.textContent = msg.aiAutoReply
      ? `${guestTag} · AI đã nói`
      : `${guestTag} · Bản dịch`;
    secondaryReplayBtn.hidden = !canReplay || hideSecondaryBecauseSame;
    secondaryReplayBtn.innerHTML = replayIcon;
    secondaryReplayBtn.classList.toggle("is-playing", isPlaying);

    if (hasTranslation && !hideSecondaryBecauseSame) {
      secondaryTextEl.textContent = msg.translatedText;
    } else if (isWaitingTranslation) {
      secondaryTextEl.innerHTML = '<span class="conv-translating-pill">Đang dịch…</span>';
    } else {
      secondaryTextEl.textContent = "";
    }
  } else {
    // Guest (or unknown): Top = translatedText (Staff lang) + replay, Bottom = originalText (Guest lang)
    primaryReplayBtn.hidden = !canReplay;
    primaryReplayBtn.innerHTML = replayIcon;
    primaryReplayBtn.classList.toggle("is-playing", isPlaying);
    secondaryReplayBtn.hidden = true;

    if (hasTranslation) {
      primaryTextEl.textContent = msg.translatedText;
    } else if (isWaitingTranslation) {
      primaryTextEl.innerHTML = '<span class="conv-translating-pill">Đang dịch…</span>';
    } else {
      primaryTextEl.textContent = msg.originalText || "…";
    }

    const showOriginalBelow = hasOriginal && (hasTranslation || isWaitingTranslation);
    dividerEl.hidden = !showOriginalBelow;
    secondarySection.hidden = !showOriginalBelow;
    secondaryTagEl.textContent = `${guestTag} · Lời nói gốc`;
    secondaryTextEl.textContent = msg.originalText || "";
  }

  const kbSourcesEl = root.querySelector(".conv-kb-sources");
  if (kbSourcesEl) {
    const sources = Array.isArray(msg.kbSources) ? msg.kbSources.filter(Boolean).slice(0, 3) : [];
    if (sources.length) {
      kbSourcesEl.hidden = false;
      kbSourcesEl.innerHTML = "";
      for (const src of sources) {
        const chip = document.createElement("span");
        chip.className = "conv-kb-chip";
        chip.textContent = src;
        kbSourcesEl.appendChild(chip);
      }
    } else {
      kbSourcesEl.hidden = true;
      kbSourcesEl.innerHTML = "";
    }
  }

  return root;
}

/**
 * Sticky auto-scroll: follows new messages only when the user is already near
 * the bottom; reveals a jump-to-latest pill when scrolled up.
 */
export class SmartAutoScroller {
  constructor(containerEl, jumpButtonEl) {
    this._el = containerEl;
    this._btn = jumpButtonEl;
    this._pinned = true;

    if (this._el) {
      this._el.addEventListener("scroll", () => {
        const gap = this._el.scrollHeight - this._el.scrollTop - this._el.clientHeight;
        this._pinned = gap < 72;
        if (this._pinned && this._btn) this._btn.classList.add("hidden");
      }, { passive: true });
    }

    if (this._btn) {
      this._btn.addEventListener("click", () => {
        this._pinned = true;
        this.scrollToBottom(true);
        this._btn.classList.add("hidden");
      });
    }
  }

  onNewContent() {
    if (!this._el) return;
    if (this._pinned) {
      this.scrollToBottom(false);
    } else if (this._btn) {
      this._btn.classList.remove("hidden");
    }
  }

  scrollToBottom(smooth = false) {
    if (!this._el) return;
    if (smooth && this._el.scrollTo) {
      this._el.scrollTo({ top: this._el.scrollHeight, behavior: "smooth" });
    } else {
      this._el.scrollTop = this._el.scrollHeight;
    }
  }

  reset() {
    this._pinned = true;
    if (this._btn) this._btn.classList.add("hidden");
  }
}

let activeReplayStop = null;

/**
 * Replay a turn's translated audio (24kHz PCM16 chunks if captured, else Web Speech fallback).
 * Returns duration estimate in ms via callbacks so callers can gate the mic against echo.
 */
export async function playTurnAudio(
  msg,
  { outputPrefs = [], activeContext = null, fallbackLang = "en", onStart = null, onEnd = null } = {}
) {
  if (activeReplayStop) {
    activeReplayStop();
    activeReplayStop = null;
  }

  const chunks = msg && Array.isArray(msg.audioChunks) ? msg.audioChunks : [];
  if (chunks.length > 0) {
    let totalBytes = 0;
    for (const c of chunks) totalBytes += c.byteLength;
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const c of chunks) {
      merged.set(new Uint8Array(c), offset);
      offset += c.byteLength;
    }
    const sampleCount = Math.floor(totalBytes / 2);
    if (sampleCount > 0) {
      const int16 = new Int16Array(merged.buffer, 0, sampleCount);
      const float32 = new Float32Array(sampleCount);
      for (let i = 0; i < sampleCount; i++) float32[i] = int16[i] / 32768;

      const ownsCtx = !activeContext;
      const ctx = activeContext || new AudioContext({ sampleRate: 24000 });
      if (ctx.state === "suspended") await ctx.resume();
      if (ownsCtx) await applySinkId(ctx, outputPrefs);

      const audioBuffer = ctx.createBuffer(1, sampleCount, 24000);
      audioBuffer.copyToChannel(float32, 0);
      const source = ctx.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(ctx.destination);

      let stopped = false;
      const cleanup = () => {
        if (stopped) return;
        stopped = true;
        try { source.stop(); } catch {}
        try { source.disconnect(); } catch {}
        if (ownsCtx) ctx.close().catch(() => {});
        if (activeReplayStop === cleanup) activeReplayStop = null;
        if (onEnd) onEnd();
      };

      activeReplayStop = cleanup;
      source.onended = cleanup;
      if (onStart) onStart(Math.ceil((sampleCount / 24000) * 1000));
      source.start();
      return cleanup;
    }
  }

  // Fallback: browser speechSynthesis when audio chunks weren't captured (e.g. muted turn)
  const text = (msg && msg.translatedText) || "";
  if (text && typeof window !== "undefined" && window.speechSynthesis) {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = fallbackLang || "en";
    let stopped = false;
    const cleanup = () => {
      if (stopped) return;
      stopped = true;
      window.speechSynthesis.cancel();
      if (activeReplayStop === cleanup) activeReplayStop = null;
      if (onEnd) onEnd();
    };
    activeReplayStop = cleanup;
    utter.onend = cleanup;
    utter.onerror = cleanup;
    if (onStart) onStart(Math.max(1200, text.length * 75));
    window.speechSynthesis.speak(utter);
    return cleanup;
  }

  return null;
}
