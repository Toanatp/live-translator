/**
 * app.js: JS code for the Live Translator app.
 */

/**
 * WebSocket handling
 */

import { startAudioPlayerWorklet, playSpeakerTestChime } from "./audio-player.js";
import { startAudioRecorderWorklet, getMicStream } from "./audio-recorder.js?v=20261215d";
import {
  MicLevelMonitor,
  TranscriptAccumulator,
  describeSessionState,
} from "./audio-diagnostics.js";
import {
  ConversationStore,
  detectTurnSpeaker,
  renderConversationMessage,
  SmartAutoScroller,
  playTurnAudio,
  formatTime,
} from "./conversation-ui.js?v=20261215f";
import { enhanceAllSelects, enhanceSelect, syncAllSelects } from "./modern-select.js?v=20261214u";
import { HistorySidebarController } from "./history-sidebar.js";
import { AppearanceController } from "./appearance.js";
import { GuestConnectController } from "./guest-connect.js";
import { KnowledgeAdminController } from "./knowledge-admin.js?v=20261216n";

const userId = "demo-user";
let sessionId = "demo-session-" + Math.random().toString(36).substring(7);
let websocket = null;
const overlayChannel = new BroadcastChannel("live-translator");
let is_audio = false;
let pttMode = false;
let audioInitialized = false;
// In always-on mode the Start button has nothing left to do once audio is
// running, so it becomes the microphone mute control. micRunning gates that
// second life: audioInitialized flips before the mic is actually up.
let micRunning = false;
let micMuted = false;
// Silences the translated speech without touching the microphone: the room
// still gets translated, this listener just stops hearing it out loud. Wanted
// whenever the audio is going somewhere else — a PA, another laptop, or the
// person next to you reading the captions instead.
let outputMuted = false;

let wsConnectionStatus = "connecting";
let startingAudio = false;
let lastAudioError = "";
let hardwareMicMuted = false;
let activeMicStreamLabel = "";
let previewMicError = "";
let simulSkippedTarget = false;
let simulSkippedTimer = null;
let sawInputInTurn = false;
let playoutEndMs = 0;
let playoutDoneTimer = null;
let audioPlayerNode = null;
let audioPlayerContext = null;
let audioPlayerGain = null;
let audioRecorderNode = null;
let audioRecorderContext = null;
let micStream = null;
// Devices the running pipeline actually settled on, so a device-list change can
// tell whether a better-ranked one has appeared. "" means the system default.
let activeInputDeviceId = "";
let activeOutputDeviceId = "";

const SIMUL_KEY = "live-translator.simul";
let simulMode = localStorage.getItem(SIMUL_KEY) === "true";
// Conversation = bidirectional interpreter between the two chosen languages.
// It is now the only alternative to Simul, so it has no toggle and no stored
// preference of its own: anything that is not Simul is a conversation.
let convoMode = !simulMode;

const CONVO_MODEL_KEY = "live-translator.model.convo";
const SIMUL_MODEL_KEY = "live-translator.model.simul";
const PAUSE_PRESET_KEY = "live-translator.vad.pausePreset";
const ASSISTANT_MODE_KEY = "live-translator.assistantMode";
const AI_NOISE_KEY = "live-translator.audio.aiNoiseSuppression";
const aiNoiseToggle = document.getElementById("aiNoiseToggle");

const ASSISTANT_MODE_META = {
  human: { label: "Người thật", title: "Chế độ 1 · Chỉ người thật" },
  suggest: { label: "Gợi ý AI", title: "Chế độ 2 · Gợi ý AI" },
  auto: { label: "AI tự trả lời", title: "Chế độ 3 · AI tự trả lời" },
};
let assistantMode = (function () {
  const saved = localStorage.getItem(ASSISTANT_MODE_KEY) || "human";
  return saved in ASSISTANT_MODE_META ? saved : "human";
})();
let activeSessionAssistantMode = assistantMode;
let knowledgeBaseStatus = null;
let currentAutoReplyTurnId = null;
let pendingAutoKbSources = [];
let activeSuggestion = null;
let suggestionRequestSeq = 0;
let suggestionAudioEl = null;
let suggestionSpeaking = false;

const assistantModeSwitcher = document.getElementById("assistantModeSwitcher");
const assistantModeBtn = document.getElementById("assistantModeBtn");
const assistantModeLabel = document.getElementById("assistantModeLabel");
const assistantModeMenu = document.getElementById("assistantModeMenu");
const assistantModeSelect = document.getElementById("assistantModeSelect");
const assistantKbSummary = document.getElementById("assistantKbSummary");
const settingsKbStats = document.getElementById("settingsKbStats");
const kbTestInput = document.getElementById("kbTestInput");
const kbTestRunBtn = document.getElementById("kbTestRunBtn");
const kbTestResult = document.getElementById("kbTestResult");

const aiSuggestionTray = document.getElementById("aiSuggestionTray");
const aiSuggestionHeading = document.getElementById("aiSuggestionHeading");
const aiSuggestionScenario = document.getElementById("aiSuggestionScenario");
const aiSuggestionStaffText = document.getElementById("aiSuggestionStaffText");
const aiSuggestionGuestText = document.getElementById("aiSuggestionGuestText");
const aiSuggestionSources = document.getElementById("aiSuggestionSources");
const aiSuggestionSpeakBtn = document.getElementById("aiSuggestionSpeakBtn");
const aiSuggestionSpeakLabel = document.getElementById("aiSuggestionSpeakLabel");
const aiSuggestionDismissBtn = document.getElementById("aiSuggestionDismissBtn");
const aiSuggestionClose = document.getElementById("aiSuggestionClose");

function isKbAutoReplyActive() {
  return !simulMode && assistantMode === "auto";
}

function updateKbStatusUi(status) {
  if (!status) return;
  knowledgeBaseStatus = status;
  const st = status.stats || {};
  const summary = status.loaded
    ? `${status.bot?.brand || "Bảo Hành One"} · ${st.documents || 0} tài liệu · ${st.qas || 0} Q&A · ${st.scenarios || 0} tình huống`
    : "Chưa nạp tài liệu huấn luyện";
  if (assistantKbSummary) assistantKbSummary.textContent = summary;
  if (settingsKbStats) {
    settingsKbStats.textContent = status.loaded
      ? `${status.bot?.name || "Bot"} (${status.bot?.brand || "Bảo Hành One"}): ${st.documents || 0} tài liệu (${st.chunks || 0} đoạn), ${st.qas || 0} Hỏi–Đáp, ${st.scenarios || 0} tình huống đang bật.`
      : "Chưa có dữ liệu huấn luyện trong data/knowledge/baohanhone-kb.json.";
  }
}

function syncAssistantModeUi() {
  const meta = ASSISTANT_MODE_META[assistantMode] || ASSISTANT_MODE_META.human;
  if (assistantModeSwitcher) {
    assistantModeSwitcher.hidden = simulMode;
  }
  if (assistantModeBtn) {
    assistantModeBtn.dataset.mode = assistantMode;
    assistantModeBtn.title = meta.title;
  }
  if (assistantModeLabel) {
    assistantModeLabel.textContent = meta.label;
  }
  if (assistantModeMenu) {
    for (const opt of assistantModeMenu.querySelectorAll(".assistant-mode-option")) {
      const isMatch = opt.dataset.assistantMode === assistantMode;
      opt.classList.toggle("active", isMatch);
      opt.setAttribute("aria-checked", String(isMatch));
    }
  }
  if (assistantModeSelect && assistantModeSelect.value !== assistantMode) {
    assistantModeSelect.value = assistantMode;
    syncAllSelects();
  }
  if (assistantMode !== "suggest" || simulMode) {
    hideAiSuggestionTray();
  }
}

function setAssistantMode(nextMode, { reconnectIfNeeded = true } = {}) {
  const resolved = nextMode in ASSISTANT_MODE_META ? nextMode : "human";
  const prev = assistantMode;
  assistantMode = resolved;
  localStorage.setItem(ASSISTANT_MODE_KEY, resolved);
  syncAssistantModeUi();
  if (assistantModeMenu) {
    assistantModeMenu.classList.add("hidden");
    if (assistantModeBtn) assistantModeBtn.setAttribute("aria-expanded", "false");
  }
  if (prev !== resolved) {
    // Only Mode 3 changes the Gemini Live session systemInstruction & tools;
    // switching between Mode 1 and Mode 2 is instant without reconnecting!
    if (reconnectIfNeeded && !simulMode && (prev === "auto" || resolved === "auto")) {
      reconnectWithNewLanguage({ preserveMessages: true });
    }
  }
}

if (assistantModeBtn && assistantModeMenu) {
  assistantModeBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const willOpen = assistantModeMenu.classList.contains("hidden");
    assistantModeMenu.classList.toggle("hidden", !willOpen);
    assistantModeBtn.setAttribute("aria-expanded", String(willOpen));
  });
  for (const opt of assistantModeMenu.querySelectorAll(".assistant-mode-option")) {
    opt.addEventListener("click", () => {
      setAssistantMode(opt.dataset.assistantMode);
    });
  }
  document.addEventListener("click", (e) => {
    if (!assistantModeMenu.classList.contains("hidden") && !assistantModeSwitcher.contains(e.target)) {
      assistantModeMenu.classList.add("hidden");
      assistantModeBtn.setAttribute("aria-expanded", "false");
    }
  });
}

if (assistantModeSelect) {
  assistantModeSelect.value = assistantMode;
  assistantModeSelect.addEventListener("change", () => {
    setAssistantMode(assistantModeSelect.value);
  });
}

function hideAiSuggestionTray() {
  suggestionRequestSeq += 1;
  activeSuggestion = null;
  if (aiSuggestionTray) {
    aiSuggestionTray.classList.add("hidden");
    aiSuggestionTray.classList.remove("is-loading");
  }
}

function showAiSuggestionLoading() {
  if (!aiSuggestionTray) return;
  aiSuggestionTray.classList.remove("hidden");
  aiSuggestionTray.classList.add("is-loading");
  if (aiSuggestionHeading) aiSuggestionHeading.textContent = "Đang tra cứu tài liệu Bảo Hành One…";
  if (aiSuggestionScenario) aiSuggestionScenario.classList.add("hidden");
  if (aiSuggestionStaffText) aiSuggestionStaffText.textContent = "Đang phân tích tình huống và soạn câu trả lời gợi ý…";
  if (aiSuggestionGuestText) aiSuggestionGuestText.classList.add("hidden");
  if (aiSuggestionSources) aiSuggestionSources.classList.add("hidden");
  if (aiSuggestionSpeakBtn) aiSuggestionSpeakBtn.disabled = true;
}

function renderAiSuggestionCard(suggestion) {
  if (!aiSuggestionTray || !suggestion) return;
  activeSuggestion = suggestion;
  aiSuggestionTray.classList.remove("hidden", "is-loading");
  if (aiSuggestionHeading) aiSuggestionHeading.textContent = "Gợi ý trả lời từ AI";
  if (aiSuggestionScenario) {
    if (suggestion.matchedScenario) {
      aiSuggestionScenario.textContent = suggestion.matchedScenario;
      aiSuggestionScenario.classList.remove("hidden");
    } else {
      aiSuggestionScenario.classList.add("hidden");
    }
  }
  if (aiSuggestionStaffText) {
    aiSuggestionStaffText.textContent = suggestion.replyStaffLang || suggestion.replyGuestLang || "";
  }
  const hasDistinctGuest =
    suggestion.replyGuestLang &&
    suggestion.replyGuestLang.trim() &&
    suggestion.replyGuestLang.trim() !== (suggestion.replyStaffLang || "").trim();
  if (aiSuggestionGuestText) {
    if (hasDistinctGuest) {
      aiSuggestionGuestText.textContent = suggestion.replyGuestLang;
      aiSuggestionGuestText.classList.remove("hidden");
    } else {
      aiSuggestionGuestText.classList.add("hidden");
    }
  }
  if (aiSuggestionSources) {
    const docs = (suggestion.sources && suggestion.sources.docs) || [];
    const uniqueTitles = [...new Set(docs.map((d) => d.title).filter(Boolean))].slice(0, 3);
    if (uniqueTitles.length) {
      aiSuggestionSources.innerHTML = "";
      for (const title of uniqueTitles) {
        const chip = document.createElement("span");
        chip.className = "ai-source-chip";
        chip.textContent = title;
        aiSuggestionSources.appendChild(chip);
      }
      aiSuggestionSources.classList.remove("hidden");
    } else {
      aiSuggestionSources.classList.add("hidden");
    }
  }
  if (aiSuggestionSpeakBtn) aiSuggestionSpeakBtn.disabled = false;
  if (aiSuggestionSpeakLabel) aiSuggestionSpeakLabel.textContent = "Phát cho khách";
}

function recentHistoryForSuggestion() {
  const all = conversationStore.all ? conversationStore.all() : [];
  return all.slice(-6).map((m) => ({
    role: m.speaker === "staff" ? "staff" : "guest",
    text: m.speaker === "staff" ? (m.originalText || m.translatedText || "") : (m.translatedText || m.originalText || ""),
  }));
}

async function requestAiSuggestionForTurn(msg) {
  if (!msg || simulMode || assistantMode !== "suggest") return;
  const guestText = (msg.originalText || "").trim();
  const translatedVi = (msg.translatedText || "").trim();
  if ((guestText.length + translatedVi.length) < 4) return;

  const seq = ++suggestionRequestSeq;
  showAiSuggestionLoading();

  const staffLang = getStaffLangCode();
  let guestLang = getGuestLangCode();
  if (!guestLang || guestLang === "auto") {
    guestLang = (detectedGuestLang && detectedGuestLang.code) || (staffLang === "en" ? "vi" : "en");
  }

  try {
    const resp = await fetch("/api/knowledge/suggest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        guestText,
        translatedVi,
        staffLang,
        guestLang,
        history: recentHistoryForSuggestion(),
      }),
    });
    if (seq !== suggestionRequestSeq) return;
    if (!resp.ok) {
      let detail = "";
      try {
        const errBody = await resp.json();
        detail = errBody && errBody.detail ? errBody.detail : "";
      } catch {
        // ignore
      }
      hideAiSuggestionTray();
      if (detail) addSystemMessage(detail);
      return;
    }
    const data = await resp.json();
    if (seq !== suggestionRequestSeq) return;
    if (data && (data.replyStaffLang || data.replyGuestLang)) {
      renderAiSuggestionCard(data);
    } else {
      hideAiSuggestionTray();
    }
  } catch (err) {
    console.warn("AI suggestion fetch failed:", err);
    if (seq === suggestionRequestSeq) hideAiSuggestionTray();
  }
}

async function ensureAudioPlayerReady() {
  if (audioPlayerNode && audioPlayerContext) {
    if (audioPlayerContext.state === "suspended") {
      try {
        await audioPlayerContext.resume();
      } catch {
        // ignore
      }
    }
    return true;
  }
  try {
    const outputPrefs = getPriority(AUDIO_OUTPUT_KEY);
    const [node, ctx, sinkId, gain] = await startAudioPlayerWorklet(outputPrefs);
    audioPlayerNode = node;
    audioPlayerContext = ctx;
    activeOutputDeviceId = sinkId;
    audioPlayerGain = gain;
    ctx.addEventListener("statechange", refreshSessionStatus);
    applyOutputGain();
    if (ctx.state === "suspended") {
      await ctx.resume().catch(() => {});
    }
    return true;
  } catch (err) {
    console.warn("Could not initialize streaming audio player:", err);
    return false;
  }
}

async function streamSpeechToSpeaker({ text, voice, language, turnId = null }) {
  const playerReady = await ensureAudioPlayerReady();
  const resp = await fetch("/api/knowledge/speak-stream", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, voice, language }),
  });
  if (!resp.ok || !resp.body) {
    throw new Error(`HTTP ${resp.status}`);
  }

  const reader = resp.body.getReader();
  let leftover = null;
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || !value.byteLength) continue;

    let combined;
    if (leftover && leftover.byteLength) {
      combined = new Uint8Array(leftover.byteLength + value.byteLength);
      combined.set(leftover, 0);
      combined.set(value, leftover.byteLength);
      leftover = null;
    } else {
      combined = value;
    }

    const usableLen = combined.byteLength - (combined.byteLength % 2);
    if (combined.byteLength % 2 === 1) {
      leftover = combined.slice(usableLen);
    }
    if (usableLen <= 0) continue;

    const pcmBuf = combined.buffer.slice(
      combined.byteOffset,
      combined.byteOffset + usableLen
    );
    totalBytes += usableLen;

    if (turnId) {
      conversationStore.appendAudio(turnId, pcmBuf);
    }
    if (playerReady && audioPlayerNode && !outputMuted) {
      audioPlayerNode.port.postMessage(pcmBuf);
      noteOutputAudioChunk(usableLen);
      replayGuardUntilMs = Math.max(replayGuardUntilMs, playoutEndMs + 500);
    }
  }

  if (totalBytes < 400) {
    throw new Error("Empty PCM stream");
  }

  // Wait until queued PCM finishes playing before returning so playing indicator
  // turns off right when the voice finishes speaking.
  const remainingMs = Math.max(0, playoutEndMs - performance.now() + 120);
  if (remainingMs > 0) {
    await new Promise((r) => setTimeout(r, remainingMs));
  }
  return totalBytes;
}

async function speakActiveSuggestion() {
  if (!activeSuggestion || suggestionSpeaking) return;
  const suggestion = activeSuggestion;
  const speakText = (suggestion.replyGuestLang || suggestion.replyStaffLang || "").trim();
  if (!speakText) return;

  suggestionSpeaking = true;

  const staffLang = suggestion.staffLang || getStaffLangCode();
  const guestLang = suggestion.guestLang || getGuestLangCode() || "en";
  const voice = (getVoiceSettings && getVoiceSettings().voice) || "Puck";

  // 1. Immediately dismiss the floating suggestion tray and promote the reply
  //    into the main conversation stream as a normal Staff message card!
  hideAiSuggestionTray();

  const turnId = `suggest-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const docs = ((suggestion.sources && suggestion.sources.docs) || []).map((d) => d.title);
  const uniqueDocs = [...new Set(docs.filter(Boolean))].slice(0, 2);
  conversationStore.upsert(turnId, {
    turnId,
    speaker: "staff",
    speakerManual: true,
    aiSuggested: true,
    kbSources: uniqueDocs,
    originalText: suggestion.replyStaffLang || speakText,
    translatedText: speakText,
    sourceLanguage: staffLang,
    targetLanguage: guestLang,
    timestamp: Date.now(),
    status: "completed",
    isFinal: true,
  });
  playingTurnId = turnId;
  renderTurn(turnId);
  if (scroller) scroller.scrollToBottom(true);
  if (historySidebar) historySidebar.persistTurn(conversationStore.get(turnId));

  // 2. Stream low-latency 24kHz PCM directly to the speaker (~1s to first audio)
  try {
    await streamSpeechToSpeaker({
      text: speakText,
      voice,
      language: guestLang,
      turnId,
    });
  } catch (err) {
    console.warn("Streaming suggestion speech failed, trying browser fallback:", err);
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      await new Promise((resolve) => {
        try {
          window.speechSynthesis.cancel();
          const utter = new SpeechSynthesisUtterance(speakText);
          utter.lang = guestLang === "vi" ? "vi-VN" : guestLang;
          replayGuardUntilMs = Math.max(replayGuardUntilMs, performance.now() + 6000);
          utter.onend = () => resolve();
          utter.onerror = () => resolve();
          window.speechSynthesis.speak(utter);
        } catch {
          resolve();
        }
      });
    } else {
      addSystemMessage("Không thể phát giọng đọc gợi ý. Vui lòng thử lại.");
    }
  } finally {
    suggestionSpeaking = false;
    if (playingTurnId === turnId) {
      playingTurnId = null;
      renderTurn(turnId);
    }
  }
}

if (aiSuggestionSpeakBtn) {
  aiSuggestionSpeakBtn.addEventListener("click", speakActiveSuggestion);
}
if (aiSuggestionDismissBtn) {
  aiSuggestionDismissBtn.addEventListener("click", hideAiSuggestionTray);
}
if (aiSuggestionClose) {
  aiSuggestionClose.addEventListener("click", hideAiSuggestionTray);
}

// Docked Right Flow Simulator Panel inside Settings -> Kho kiến thức
const kbSplitLayout = document.getElementById("kbSplitLayout");
const kbSimPanel = document.getElementById("kbSimPanel");
const kbSimToggleBtn = document.getElementById("kbSimToggleBtn");
const kbSimCloseBtn = document.getElementById("kbSimCloseBtn");
const kbSimResetBtn = document.getElementById("kbSimResetBtn");
const kbSimLangSelect = document.getElementById("kbSimLangSelect");
const kbSimMessages = document.getElementById("kbSimMessages");
const kbSimForm = document.getElementById("kbSimForm");
const kbSimEmptyHtml = kbSimMessages ? kbSimMessages.innerHTML : "";
let kbSimHistory = [];
let kbSimBusy = false;

function setKbSimOpen(open) {
  if (!kbSplitLayout || !kbSimPanel) return;
  kbSplitLayout.classList.toggle("is-sim-hidden", !open);
  if (kbSimToggleBtn) {
    kbSimToggleBtn.classList.toggle("active", open);
    kbSimToggleBtn.setAttribute("aria-pressed", String(open));
  }
}

if (kbSimToggleBtn) {
  kbSimToggleBtn.classList.add("active");
  kbSimToggleBtn.addEventListener("click", () => {
    const isHidden = kbSplitLayout && kbSplitLayout.classList.contains("is-sim-hidden");
    setKbSimOpen(isHidden);
    if (isHidden && kbTestInput) kbTestInput.focus();
  });
}
if (kbSimCloseBtn) {
  kbSimCloseBtn.addEventListener("click", () => setKbSimOpen(false));
}

function bindKbSimQuickChips() {
  if (!kbSimMessages) return;
  for (const chip of kbSimMessages.querySelectorAll("[data-sim-prompt]")) {
    chip.addEventListener("click", () => {
      const prompt = chip.dataset.simPrompt || "";
      if (kbTestInput) kbTestInput.value = prompt;
      runSettingsKbTest();
    });
  }
}
bindKbSimQuickChips();

function resetKbSimulator() {
  kbSimHistory = [];
  if (kbSimMessages) {
    kbSimMessages.innerHTML = kbSimEmptyHtml;
    bindKbSimQuickChips();
  }
  if (kbTestInput) kbTestInput.value = "";
}
if (kbSimResetBtn) {
  kbSimResetBtn.addEventListener("click", resetKbSimulator);
}

async function runSettingsKbTest() {
  if (!kbTestInput || !kbSimMessages || kbSimBusy) return;
  const q = kbTestInput.value.trim();
  if (!q) return;

  kbSimBusy = true;
  kbTestInput.value = "";
  if (kbTestRunBtn) kbTestRunBtn.disabled = true;

  // Clear empty state on first message
  const emptyEl = kbSimMessages.querySelector(".kb-sim-empty");
  if (emptyEl) emptyEl.remove();

  // Render guest bubble
  const guestBubble = document.createElement("div");
  guestBubble.className = "kb-sim-msg is-guest";
  guestBubble.innerHTML = `<div class="kb-sim-bubble"></div>`;
  guestBubble.querySelector(".kb-sim-bubble").textContent = q;
  kbSimMessages.appendChild(guestBubble);

  // Render thinking placeholder bubble
  const botWrap = document.createElement("div");
  botWrap.className = "kb-sim-msg is-bot is-thinking";
  botWrap.innerHTML = `<div class="kb-sim-bubble"><span class="kb-sim-thinking">Đang tra cứu tài liệu &amp; suy luận…</span></div>`;
  kbSimMessages.appendChild(botWrap);
  kbSimMessages.scrollTop = kbSimMessages.scrollHeight;

  const guestLang = (kbSimLangSelect && kbSimLangSelect.value) || "en";

  try {
    const resp = await fetch("/api/knowledge/suggest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        guestText: q,
        translatedVi: q,
        staffLang: "vi",
        guestLang,
        history: kbSimHistory.slice(-8),
      }),
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.detail || "Lỗi truy vấn");

    kbSimHistory.push({ role: "guest", text: q });
    kbSimHistory.push({ role: "staff", text: data.replyStaffLang || data.replyGuestLang || "" });

    const docs = [...new Set(((data.sources && data.sources.docs) || []).map((d) => d.title))].slice(0, 3);
    botWrap.classList.remove("is-thinking");
    const bubble = botWrap.querySelector(".kb-sim-bubble");
    bubble.innerHTML = "";

    if (data.matchedScenario || data.needsHumanEscalation) {
      const topTags = document.createElement("div");
      topTags.className = "kb-sim-tags";
      if (data.matchedScenario) {
        const scTag = document.createElement("span");
        scTag.className = "kb-sim-scen-tag";
        scTag.textContent = data.matchedScenario;
        topTags.appendChild(scTag);
      }
      if (data.needsHumanEscalation) {
        const escTag = document.createElement("span");
        escTag.className = "kb-mini-warn";
        escTag.textContent = "Chuyển NV";
        topTags.appendChild(escTag);
      }
      bubble.appendChild(topTags);
    }

    const viP = document.createElement("p");
    viP.className = "kb-test-vi";
    viP.textContent = data.replyStaffLang || data.replyGuestLang || "";
    bubble.appendChild(viP);

    if (
      data.replyGuestLang &&
      data.replyGuestLang.trim() &&
      data.replyGuestLang.trim() !== (data.replyStaffLang || "").trim()
    ) {
      const guestP = document.createElement("p");
      guestP.className = "kb-test-en";
      guestP.textContent = data.replyGuestLang;
      bubble.appendChild(guestP);
    }

    if (docs.length) {
      const srcWrap = document.createElement("div");
      srcWrap.className = "kb-sim-sources";
      for (const title of docs) {
        const chip = document.createElement("span");
        chip.className = "conv-kb-chip";
        chip.textContent = title;
        srcWrap.appendChild(chip);
      }
      bubble.appendChild(srcWrap);
    }

    const listenBtn = document.createElement("button");
    listenBtn.type = "button";
    listenBtn.className = "kb-sim-listen-btn";
    listenBtn.textContent = "🔊 Nghe giọng đọc";
    listenBtn.addEventListener("click", async () => {
      listenBtn.disabled = true;
      listenBtn.textContent = "Đang phát…";
      try {
        const speakText = guestLang === "vi"
          ? (data.replyStaffLang || data.replyGuestLang)
          : (data.replyGuestLang || data.replyStaffLang);
        await streamSpeechToSpeaker({
          text: speakText,
          voice: (getVoiceSettings && getVoiceSettings().voice) || "Puck",
          language: guestLang,
        });
      } catch {
        listenBtn.textContent = "Lỗi phát âm";
      } finally {
        listenBtn.disabled = false;
        listenBtn.textContent = "🔊 Nghe giọng đọc";
      }
    });
    bubble.appendChild(listenBtn);
  } catch (err) {
    botWrap.classList.remove("is-thinking");
    botWrap.querySelector(".kb-sim-bubble").textContent = "Lỗi: " + (err.message || err);
  } finally {
    kbSimBusy = false;
    if (kbTestRunBtn) kbTestRunBtn.disabled = false;
    kbSimMessages.scrollTop = kbSimMessages.scrollHeight;
    if (kbTestInput) kbTestInput.focus();
  }
}

if (kbSimForm) {
  kbSimForm.addEventListener("submit", (e) => {
    e.preventDefault();
    runSettingsKbTest();
  });
}

async function enrichAutoTurnVietnamese(turnId, fieldToFill, textToTranslate) {
  const staffLang = getStaffLangCode();
  const clean = (textToTranslate || "").trim();
  if (!clean || clean.length < 3) return;
  // Skip if text already appears to be in Vietnamese when staff speaks Vietnamese
  if (staffLang === "vi" && /[ăâđêôơưĂÂĐÊÔƠƯ\u1ea0-\u1ef9]/.test(clean)) return;
  try {
    const guestLang = getGuestLangCode();
    const srcLang = guestLang && guestLang !== "auto" && guestLang !== staffLang ? guestLang : "en";
    const resp = await fetch("/api/translate-text", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: clean,
        source: srcLang,
        target: staffLang,
        bidirectional: false,
      }),
    });
    if (!resp.ok) return;
    const data = await resp.json();
    const translated = (data && data.text || "").trim();
    if (!translated || translated === clean) return;
    const msg = conversationStore.get(turnId);
    if (!msg) return;
    conversationStore.upsert(turnId, { [fieldToFill]: translated });
    renderTurn(turnId);
    if (historySidebar) historySidebar.persistTurn(conversationStore.get(turnId));
  } catch {
    // non-fatal enrichment
  }
}

function getAiNoiseSuppression() {
  return localStorage.getItem(AI_NOISE_KEY) === "true";
}

if (aiNoiseToggle) {
  aiNoiseToggle.checked = getAiNoiseSuppression();
  aiNoiseToggle.addEventListener("change", async () => {
    localStorage.setItem(AI_NOISE_KEY, aiNoiseToggle.checked ? "true" : "false");
    if (audioRecorderContext && !deviceSwitchInFlight) {
      deviceSwitchInFlight = true;
      try {
        await restartRecorder();
      } catch (err) {
        console.error("Failed to toggle AI noise suppression:", err);
      } finally {
        deviceSwitchInFlight = false;
      }
    }
  });
}
const VOICE_KEY = "live-translator.voice";
const VOICE_MODE_KEY = "live-translator.voiceMode";
const TRANSLATION_STYLE_KEY = "live-translator.translationStyle";
let simulGlossaryModels = new Set(["gemini-4-live-translate"]);
let simulSpeakerMatchModels = new Set();
let activeSessionModel = "";
let activeVoiceSettings = null;
let activePausePreset = "";
let activeManualVad = false;
let pttActivityOpen = false;
const convoModelSelect = document.getElementById("convoModelSelect");
const simulModelSelect = document.getElementById("simulModelSelect");
const convoModelBadge = document.getElementById("convoModelBadge");
const simulModelBadge = document.getElementById("simulModelBadge");
const pausePresetSelect = document.getElementById("pausePresetSelect");
const voiceModeSelect = document.getElementById("voiceModeSelect");
const voiceSelect = document.getElementById("voiceSelect");
const translationStyleSelect = document.getElementById("translationStyleSelect");
const guestActions = document.getElementById("guestActions");
const micStatusPill = document.getElementById("micStatusPill");
const activeMicNameEl = document.getElementById("activeMicName");
const mainMicMeterFill = document.getElementById("mainMicMeterFill");
const sessionStateBadge = document.getElementById("sessionStateBadge");
const sessionStateText = document.getElementById("sessionStateText");
const modalMicMeter = document.getElementById("modalMicMeter");
const modalMicMeterFill = document.getElementById("modalMicMeterFill");
const modalMicStatus = document.getElementById("modalMicStatus");
const testSpeakerBtn = document.getElementById("testSpeakerBtn");
const speakerStatusNote = document.getElementById("speakerStatusNote");
const guestLangLockBtn = document.getElementById("guestLangLockBtn");
const newGuestBtn = document.getElementById("newGuestBtn");
const scrollToBottomBtn = document.getElementById("scrollToBottomBtn");
const liveActivityBar = document.getElementById("liveActivityBar");
const liveActivityText = document.getElementById("liveActivityText");
const reconnectBtn = document.getElementById("reconnectBtn");
const outputMuteLabel = document.getElementById("outputMuteLabel");
const outputMuteChip = document.getElementById("outputMuteChip");
let historySidebar = null;
let guestConnect = null;
const knowledgeAdmin = new KnowledgeAdminController({
  onStatusUpdated: (st) => updateKbStatusUi(st),
});
let replayGuardUntilMs = 0;
let playingTurnId = null;
let currentTurnId = null;
let autoDetectCode = "auto";
let autoDetectLabel = "Auto-detect";
let detectedGuestLang = null; // { code, name } | null
let guestLangLocked = false;

const sourceLangSelect = document.getElementById("sourceLang");
const targetLangSelect = document.getElementById("targetLang");

// The language pair is the first thing anyone sets and rarely the thing they
// want to change, so it is remembered per browser like the Simul toggle above.
const LANG_KEYS = {
  sourceLang: "live-translator.sourceLang",
  targetLang: "live-translator.targetLang",
};
const DEFAULT_LANGS = { sourceLang: "en", targetLang: "ja" };

function storedLang(hiddenInput) {
  return localStorage.getItem(LANG_KEYS[hiddenInput.id]) || DEFAULT_LANGS[hiddenInput.id];
}

function rememberLang(hiddenInput, code) {
  localStorage.setItem(LANG_KEYS[hiddenInput.id], code);
}

// Seed the inputs before anything reads them. The first WebSocket opens while
// the language list is still being fetched, so it takes whatever these hold —
// leave them on the markup's en/ja and the restored pair is only on screen,
// with the session itself running on the wrong languages until something else
// forces a reconnect. The stored target is already in the current mode's code
// set, so it needs no mapping here.
sourceLangSelect.value = storedLang(sourceLangSelect);
targetLangSelect.value = storedLang(targetLangSelect);

// Whether the two sides match is answerable without the language list, so the
// pair is separated here as well as after the fetch. Left to the later pass
// alone, every load of an affected browser would open a session on a pair it
// is about to abandon and immediately reconnect.
if (!simulMode && sourceLangSelect.value === targetLangSelect.value) {
  targetLangSelect.value = sourceLangSelect.value === DEFAULT_LANGS.targetLang
    ? DEFAULT_LANGS.sourceLang
    : DEFAULT_LANGS.targetLang;
}

// Hide subtitle when it would overlap controls or when header wraps
{
  const subtitle = document.querySelector(".subtitle");
  const controls = document.querySelector(".header-controls");
  const titleEl = document.querySelector("header h1");
  if (subtitle && controls && titleEl) {
    const check = () => {
      subtitle.hidden = false;
      const sr = subtitle.getBoundingClientRect();
      const cr = controls.getBoundingClientRect();
      const tr = titleEl.getBoundingClientRect();
      const overlaps = sr.top < cr.bottom && sr.bottom > cr.top && sr.right > cr.left;
      const headerWrapped = cr.top > tr.bottom - 4;
      const subtitleWraps = sr.bottom > tr.bottom + 4;
      subtitle.hidden = overlaps || headerWrapped || subtitleWraps;
    };
    requestAnimationFrame(check);
    window.addEventListener("resize", check);
  }
}

const LANG_CHECK_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';
const LANG_SEARCH_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>';

function normalizeLangSearch(str) {
  return (str || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

const KEEP_LANG_VARIANT_RE = /\((Simplified|Traditional|Brazil|Portugal)\)$/i;
function displayLanguageName(fullName) {
  if (!fullName) return "";
  if (KEEP_LANG_VARIANT_RE.test(fullName)) return fullName;
  return fullName.replace(/\s*\([^)]*\)\s*$/, "").trim() || fullName;
}

// Custom dropdown logic (ChatGPT-style floating menu with inline search & checkmarks)
function populateDropdown(hiddenInput, trigger, dropdown, selectedCode, languages, popular, allCodes) {
  dropdown.innerHTML = "";
  let foundSelected = false;

  const searchWrap = document.createElement("div");
  searchWrap.className = "custom-select-search";
  searchWrap.innerHTML = `${LANG_SEARCH_SVG}<input type="text" placeholder="Tìm kiếm ngôn ngữ…" autocomplete="off" spellcheck="false" />`;
  const searchInput = searchWrap.querySelector("input");
  searchWrap.addEventListener("click", (e) => e.stopPropagation());
  dropdown.appendChild(searchWrap);

  const listWrap = document.createElement("div");
  listWrap.className = "custom-select-list";
  dropdown.appendChild(listWrap);

  function addOption(code) {
    const div = document.createElement("div");
    div.className = "custom-select-option";
    const isSel = code === selectedCode;
    if (isSel) { div.classList.add("selected"); foundSelected = true; }
    div.dataset.value = code;
    div.dataset.searchText = normalizeLangSearch(`${languages[code]} ${code}`);

    const labelSpan = document.createElement("span");
    labelSpan.textContent = displayLanguageName(languages[code]);
    const checkSpan = document.createElement("span");
    checkSpan.className = "cs-check";
    if (isSel) checkSpan.innerHTML = LANG_CHECK_SVG;
    div.append(labelSpan, checkSpan);

    div.addEventListener("click", () => {
      const previous = hiddenInput.value;
      hiddenInput.value = code;
      rememberLang(hiddenInput, code);
      trigger.textContent = displayLanguageName(languages[code]);
      listWrap.querySelectorAll(".custom-select-option").forEach((o) => {
        o.classList.remove("selected");
        const c = o.querySelector(".cs-check");
        if (c) c.innerHTML = "";
      });
      div.classList.add("selected");
      checkSpan.innerHTML = LANG_CHECK_SVG;
      dropdown.classList.remove("open");
      // Runs before the reconnect so the session opens on the corrected pair
      // rather than on one the UI is about to move away from.
      detectedGuestLang = null;
      guestLangLocked = false;
      separateLanguages(hiddenInput, previous);
      syncAutoDetectUi();
      reconnectWithNewLanguage();
    });
    listWrap.appendChild(div);
  }

  for (const code of popular) addOption(code);
  const divider = document.createElement("div");
  divider.className = "custom-select-divider";
  listWrap.appendChild(divider);
  for (const code of allCodes) addOption(code);

  searchInput.addEventListener("input", () => {
    const q = normalizeLangSearch(searchInput.value.trim());
    divider.style.display = q ? "none" : "";
    for (const opt of listWrap.querySelectorAll(".custom-select-option")) {
      const match = !q || (opt.dataset.searchText || "").includes(q);
      opt.style.display = match ? "" : "none";
    }
  });

  if (foundSelected) {
    hiddenInput.value = selectedCode;
    trigger.textContent = displayLanguageName(languages[selectedCode]);
  } else if (popular.length > 0) {
    const fallback = popular[0];
    hiddenInput.value = fallback;
    trigger.textContent = displayLanguageName(languages[fallback]);
    const first = listWrap.querySelector(".custom-select-option");
    if (first) {
      first.classList.add("selected");
      const c = first.querySelector(".cs-check");
      if (c) c.innerHTML = LANG_CHECK_SVG;
    }
  }
}

function setupCustomSelect(hiddenInput, trigger, dropdown, defaultCode, languages, popular, allCodes) {
  populateDropdown(hiddenInput, trigger, dropdown, defaultCode, languages, popular, allCodes);

  trigger.addEventListener("click", (e) => {
    e.stopPropagation();
    // Close other dropdowns
    document.querySelectorAll(".custom-select-dropdown.open").forEach(d => {
      if (d !== dropdown) d.classList.remove("open");
    });
    const opening = !dropdown.classList.contains("open");
    dropdown.classList.toggle("open");
    if (opening) {
      const searchInput = dropdown.querySelector(".custom-select-search input");
      if (searchInput) {
        searchInput.value = "";
        searchInput.dispatchEvent(new Event("input"));
      }
      const selected = dropdown.querySelector(".selected");
      if (selected) selected.scrollIntoView({ block: "center" });
      if (searchInput) {
        requestAnimationFrame(() => searchInput.focus({ preventScroll: true }));
      }
    }
  });
}

// Close dropdowns on outside click or Escape
document.addEventListener("click", () => {
  document.querySelectorAll(".custom-select-dropdown.open").forEach(d => d.classList.remove("open"));
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    document.querySelectorAll(".custom-select-dropdown.open").forEach(d => d.classList.remove("open"));
  }
});

// Populate language selectors from API
let agentLangs = {}, agentPopular = [], agentAllCodes = [];
let simulLangs = {}, simulPopularList = [], simulAllCodes = [];

const AGENT_TO_SIMUL = { "zh": "zh-Hans", "iw": "he", "pt": "pt-BR" };
const SIMUL_TO_AGENT = { "zh-Hans": "zh", "zh-Hant": "zh", "he": "iw", "pt-BR": "pt", "pt-PT": "pt" };

/**
 * Repopulate the target dropdown for whichever mode is now active.
 *
 * *preferred* is for restoring a stored choice: the two modes do not share a
 * code set, and a stored simul-only variant (`zh-Hant`, `pt-PT`) has no agent
 * equivalent to come back through, so it is handed in directly rather than
 * round-tripped and flattened to `zh` / `pt`.
 */
function rebuildTargetDropdown(preferred) {
  const langs = simulMode ? simulLangs : agentLangs;
  const popular = simulMode ? simulPopularList : agentPopular;
  const codes = simulMode ? simulAllCodes : agentAllCodes;
  const mapTable = simulMode ? AGENT_TO_SIMUL : SIMUL_TO_AGENT;
  let current = preferred ?? targetLangSelect.value;
  // Simul requires a concrete target language; if Conversation had Auto-detect
  // on the right side, carry over the concrete language from the left side.
  if (simulMode && current === autoDetectCode && sourceLangSelect.value in langs) {
    current = sourceLangSelect.value;
  }
  if (!(current in langs) && current in mapTable) current = mapTable[current];
  populateDropdown(
    targetLangSelect, document.getElementById("targetLangTrigger"),
    document.getElementById("targetLangDropdown"), current, langs, popular, codes
  );
  // Store the code for the mode actually on screen, so the next visit restores
  // the variant that was showing rather than the one it was mapped from.
  rememberLang(targetLangSelect, targetLangSelect.value);
}

/** Move one dropdown to *code*, repainting its list so the label agrees. */
function setLangDropdown(hiddenInput, code) {
  if (hiddenInput === targetLangSelect) {
    rebuildTargetDropdown(code); // picks the right code set for the mode, and stores it
    return;
  }
  populateDropdown(
    sourceLangSelect, document.getElementById("sourceLangTrigger"),
    document.getElementById("sourceLangDropdown"), code,
    agentLangs, agentPopular, agentAllCodes
  );
  rememberLang(sourceLangSelect, sourceLangSelect.value);
}

/**
 * Keep the two sides on different languages, moving the side that was not just
 * touched. Returns whether anything had to change.
 *
 * Conversation interprets between the pair, so the same language on both sides
 * leaves it nothing to do. Reaching that state takes nothing odd: translating
 * *into* English is an ordinary Simul setup, and switching back to conversation
 * drops that English opposite the English source. Persisting the pair made it
 * stick across reloads instead of resetting, which is how a browser ends up
 * coming back English ⇄ English every time.
 *
 * Simul is exempt — it is one-way, and its source dropdown is hidden precisely
 * because the value is ignored.
 */
function separateLanguages(changedInput, previousCode) {
  if (simulMode) return false;
  if (sourceLangSelect.value !== targetLangSelect.value) return false;
  const other = changedInput === sourceLangSelect ? targetLangSelect : sourceLangSelect;
  // On a pick, the untouched side takes the value the touched one just gave up:
  // that is a straight swap of a pair the user already had, so it needs no
  // guessing. Elsewhere there is no such value and the first popular language
  // that differs is as good a choice as any.
  const replacement = previousCode && previousCode !== changedInput.value
    ? previousCode
    : agentPopular.find((c) => c !== autoDetectCode && c !== changedInput.value && c in agentLangs);
  if (!replacement) return false;
  setLangDropdown(other, replacement);
  return true;
}

// What the live session was actually opened with, as opposed to what the
// dropdowns show — the two can drift apart while the language list loads.
let connectedSource = null;
let connectedTarget = null;

async function loadLanguages() {
  const resp = await fetch("/api/languages");
  const data = await resp.json();
  window._modelName = data.model;
  window._simulModelName = data.simulModel;
  if (Array.isArray(data.simulGlossaryModels)) {
    simulGlossaryModels = new Set(data.simulGlossaryModels);
  }
  simulSpeakerMatchModels = new Set(data.simulSpeakerMatchModels || []);

  populateVoiceSelect(data.voices, data.defaultVoice);
  if (activeVoiceSettings && !activeVoiceSettings.voice && data.defaultVoice) {
    activeVoiceSettings.voice = data.defaultVoice;
  }
  populateModelSelect(
    convoModelSelect,
    data.agentModels || (data.model ? { [data.model]: "Default" } : null),
    data.model,
    CONVO_MODEL_KEY
  );
  populateModelSelect(
    simulModelSelect,
    data.simulModels || (data.simulModel ? { [data.simulModel]: "Default" } : null),
    data.simulModel,
    SIMUL_MODEL_KEY
  );
  populatePauseSelect(data.pausePresets, data.defaultPausePreset);
  if (!activeSessionModel) {
    activeSessionModel = simulMode ? data.simulModel : data.model;
  }
  if (!activePausePreset && data.defaultPausePreset) {
    activePausePreset = data.defaultPausePreset;
  }
  updateModelBadges();
  updateGlossarySimulNote();
  syncVoiceSettings();

  autoDetectCode = data.autoDetectCode || "auto";
  autoDetectLabel = data.autoDetectLabel || "Auto-detect";
  agentAllCodes = Object.keys(data.languages).sort((a, b) => data.languages[a].localeCompare(data.languages[b]));
  agentLangs = { [autoDetectCode]: autoDetectLabel, ...data.languages };
  agentPopular = [autoDetectCode, ...data.popular.filter((c) => c !== autoDetectCode)];

  simulLangs = data.simulLanguages;
  simulPopularList = data.simulPopular;
  simulAllCodes = Object.keys(simulLangs).sort((a, b) => simulLangs[a].localeCompare(simulLangs[b]));

  // Both dropdowns are built from the agent code set first, whatever the mode,
  // so a target stored while in Simul has to come back through the reverse map
  // to be found here at all — otherwise it reads as unknown and the stored
  // choice is quietly replaced by the first popular language.
  const savedTarget = storedLang(targetLangSelect);
  const agentTarget = savedTarget in agentLangs ? savedTarget : (SIMUL_TO_AGENT[savedTarget] ?? savedTarget);

  setupCustomSelect(
    sourceLangSelect, document.getElementById("sourceLangTrigger"),
    document.getElementById("sourceLangDropdown"), storedLang(sourceLangSelect),
    agentLangs, agentPopular, agentAllCodes
  );
  setupCustomSelect(
    targetLangSelect, document.getElementById("targetLangTrigger"),
    document.getElementById("targetLangDropdown"), agentTarget,
    agentLangs, agentPopular, agentAllCodes
  );

  if (simulMode) rebuildTargetDropdown(savedTarget);

  // A stored pair can be equal — most often both English, since the fallback
  // for an unknown code is the first popular language and that is English on
  // both sides. Move the target off it before the comparison below, which then
  // reopens the session on the pair actually being shown.
  separateLanguages(sourceLangSelect, null);

  // A stored code the server no longer offers has just been replaced by a
  // fallback, and Simul remaps the target on top of that. Either way the
  // session opened a moment ago is on a pair that is no longer on screen, so
  // reopen it rather than leave the two disagreeing.
  if (
    sourceLangSelect.value !== connectedSource ||
    targetLangSelect.value !== connectedTarget ||
    (getActiveModeModel() && getActiveModeModel() !== activeSessionModel)
  ) {
    reconnectWithNewLanguage();
  } else if (voiceSettingsChanged()) {
    reconnectWithNewLanguage({ preserveMessages: true });
  }
  if (data.knowledgeBase) {
    updateKbStatusUi(data.knowledgeBase);
  }
  syncAssistantModeUi();
  syncAutoDetectUi();
  refreshSessionStatus();
}
// Initial loadLanguages() is triggered once authentication is verified (see auth bootstrap below).

function getWebSocketUrl() {
  const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const source = sourceLangSelect.value;
  const target = targetLangSelect.value;
  connectedSource = source;
  connectedTarget = target;
  let url = wsProtocol + "//" + window.location.host + "/ws/" + userId + "/" + sessionId + "?source=" + source + "&target=" + target;
  if (simulMode) url += "&simul=true";
  if (convoMode) url += "&convo=true";
  return url;
}

// Get DOM elements
const messagesDiv = document.getElementById("messages");
const statusIndicator = document.getElementById("statusIndicator");
const statusText = document.getElementById("statusText");
const conversationStore = new ConversationStore();
const turnElements = new Map();
const scroller = new SmartAutoScroller(messagesDiv, scrollToBottomBtn);

// Minimal edge-hover scrollbar: hidden by default, reveals a subtle handle when
// hovering near the right viewport edge or actively scrolling.
if (messagesDiv) {
  let scrollHideTimer = null;
  document.addEventListener("mousemove", (e) => {
    const nearRightEdge = window.innerWidth - e.clientX <= 28;
    messagesDiv.classList.toggle("is-edge-hover", nearRightEdge);
  }, { passive: true });
  document.documentElement.addEventListener("mouseleave", () => {
    messagesDiv.classList.remove("is-edge-hover");
  });
  messagesDiv.addEventListener("scroll", () => {
    messagesDiv.classList.add("is-scrolling");
    clearTimeout(scrollHideTimer);
    scrollHideTimer = setTimeout(() => {
      messagesDiv.classList.remove("is-scrolling");
    }, 900);
  }, { passive: true });
}
const inputAccumulator = new TranscriptAccumulator();
const outputAccumulator = new TranscriptAccumulator();
let hasOutputTranscriptionInTurn = false;
let simulIdleTimer = null;
const SIMUL_IDLE_MS = 2000;

function getStaffLangCode() {
  if (simulMode) return targetLangSelect.value || "vi";
  if (sourceLangSelect.value === autoDetectCode) return targetLangSelect.value || "vi";
  return sourceLangSelect.value || "vi";
}

function getGuestLangCode() {
  if (simulMode) return "auto";
  if (sourceLangSelect.value === autoDetectCode || targetLangSelect.value === autoDetectCode) {
    return (detectedGuestLang && detectedGuestLang.code) || "auto";
  }
  return targetLangSelect.value || "en";
}

function ensureActiveTurn() {
  if (currentTurnId && conversationStore.get(currentTurnId)) {
    return currentTurnId;
  }
  const id = "t-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
  currentTurnId = id;
  conversationStore.upsert(id, {
    turnId: id,
    speaker: simulMode ? "guest" : "unknown",
    sourceLanguage: getStaffLangCode(),
    targetLanguage: getGuestLangCode(),
    timestamp: Date.now(),
    status: "transcribing",
    isFinal: false,
  });
  return id;
}

function renderTurn(turnId) {
  const msg = conversationStore.get(turnId);
  if (!msg) return;

  const staffLang = getStaffLangCode();
  const guestLang = getGuestLangCode();
  if (!msg.speakerManual) {
    msg.speaker = detectTurnSpeaker({
      originalText: msg.originalText,
      translatedText: msg.translatedText,
      staffLang,
      guestLang,
      mode: simulMode ? "simul" : "conversation",
    });
  }

  const existing = turnElements.get(turnId) || null;
  const el = renderConversationMessage(existing, msg, {
    view: "host",
    staffLangCode: staffLang,
    guestLangCode: guestLang,
    isPlaying: playingTurnId === turnId,
    allowRoleToggle: !simulMode,
    onReplay: handleReplayTurn,
    onToggleRole: handleToggleTurnRole,
  });

  if (!existing) {
    turnElements.set(turnId, el);
    messagesDiv.appendChild(el);
  }
  scroller.onNewContent();
  if (guestConnect) guestConnect.publishTurn(msg);
}

function handleToggleTurnRole(turnId) {
  const msg = conversationStore.get(turnId);
  if (!msg) return;
  msg.speaker = msg.speaker === "staff" ? "guest" : "staff";
  msg.speakerManual = true;
  renderTurn(turnId);
  refreshSessionStatus();
  if (historySidebar) historySidebar.persistTurn(msg);
}

function handleReplayTurn(turnId) {
  const msg = conversationStore.get(turnId);
  if (!msg) return;
  const fallbackLang = msg.speaker === "staff" ? getGuestLangCode() : getStaffLangCode();
  playTurnAudio(msg, {
    outputPrefs: getPriority(AUDIO_OUTPUT_KEY),
    activeContext: audioPlayerContext,
    fallbackLang: fallbackLang === "auto" ? "en" : fallbackLang,
    onStart: (durationMs) => {
      const prev = playingTurnId;
      playingTurnId = turnId;
      // Gate mic forwarding while replaying so speaker output cannot loop back.
      replayGuardUntilMs = performance.now() + durationMs + 350;
      if (prev && prev !== turnId) renderTurn(prev);
      renderTurn(turnId);
      refreshSessionStatus();
    },
    onEnd: () => {
      const prev = playingTurnId;
      playingTurnId = null;
      if (prev) renderTurn(prev);
      refreshSessionStatus();
    },
  }).catch((err) => {
    console.warn("Replay audio failed:", err);
  });
}

function clearConversationFeed() {
  conversationStore.clear();
  turnElements.clear();
  messagesDiv.innerHTML = "";
  lastFinalizedMissingInput = null;
  lastFinalizedMissingOutput = null;
  scroller.reset();
  if (guestConnect) guestConnect.publishClear();
}

let convoPauseTimer = null;
let convoTurnWatchdog = null;
let lastFinalizedMissingInput = null;
let lastFinalizedMissingOutput = null;
const CONVO_PAUSE_TO_TRANSLATING_MS = 1200;
const CONVO_STALL_TIMEOUT_MS = 7500;
const CONVO_OUTPUT_STALL_TIMEOUT_MS = 8000;
const LATE_INPUT_ATTACH_WINDOW_MS = 2000;
const LATE_OUTPUT_ATTACH_WINDOW_MS = 3000;

function clearConvoTimers() {
  if (convoPauseTimer) { clearTimeout(convoPauseTimer); convoPauseTimer = null; }
  if (convoTurnWatchdog) { clearTimeout(convoTurnWatchdog); convoTurnWatchdog = null; }
}

function armConvoTurnWatchdog(timeoutMs) {
  if (simulMode) return;
  if (convoTurnWatchdog) clearTimeout(convoTurnWatchdog);
  convoTurnWatchdog = setTimeout(() => {
    convoTurnWatchdog = null;
    if (!currentTurnId || pttActivityOpen) return;
    // If Gemini stayed silent (e.g. echo guard or noise) without emitting
    // turnComplete, finalize cleanly so the UI never freezes on "Đang dịch…".
    finalizeTurn();
  }, timeoutMs);
}

function scheduleConvoTranslatingState(turnId) {
  if (simulMode) return;
  if (convoPauseTimer) clearTimeout(convoPauseTimer);
  convoPauseTimer = setTimeout(() => {
    convoPauseTimer = null;
    if (currentTurnId !== turnId || pttActivityOpen) return;
    const msg = conversationStore.get(turnId);
    if (msg && !msg.translatedText && msg.status === "transcribing") {
      msg.status = "translating";
      renderTurn(turnId);
      refreshSessionStatus();
    }
  }, CONVO_PAUSE_TO_TRANSLATING_MS);
}

function loadHistoricalConversation(conv, focusMessageId = null) {
  finalizeTurn();
  clearConversationFeed();
  if (!conv || !Array.isArray(conv.messages)) return;
  const staffLang = conv.sourceLang || getStaffLangCode();
  const guestLang = conv.targetLang || getGuestLangCode();
  for (const m of conv.messages) {
    const id = m.id || m.turnId;
    const stored = conversationStore.upsert(id, {
      turnId: m.turnId || id,
      speaker: m.speaker || "unknown",
      speakerManual: Boolean(m.speakerManual),
      originalText: m.originalText || "",
      translatedText: m.translatedText || "",
      sourceLanguage: m.sourceLanguage || staffLang,
      targetLanguage: m.targetLanguage || guestLang,
      timestamp: m.timestamp || Date.now(),
      status: "completed",
      isFinal: true,
    });
    const el = renderConversationMessage(null, stored, {
      view: "host",
      staffLangCode: staffLang,
      guestLangCode: guestLang,
      isPlaying: playingTurnId === id,
      allowRoleToggle: conv.mode !== "simul",
      onReplay: handleReplayTurn,
      onToggleRole: handleToggleTurnRole,
    });
    turnElements.set(id, el);
    messagesDiv.appendChild(el);
  }
  const focusedEl = focusMessageId ? turnElements.get(focusMessageId) : null;
  if (focusedEl) {
    focusedEl.scrollIntoView({ behavior: "smooth", block: "center" });
    focusedEl.classList.add("is-search-highlight");
    setTimeout(() => focusedEl.classList.remove("is-search-highlight"), 2200);
  } else {
    scroller.scrollToBottom(false);
  }
}

function finalizeTurn() {
  clearConvoTimers();
  lastFinalizedMissingInput = null;
  lastFinalizedMissingOutput = null;
  const wasAutoReply = isKbAutoReplyActive();
  let finalizedGuestMsgForSuggest = null;
  let finalizedAutoGuestId = null;
  let finalizedAutoReplyId = null;

  if (currentTurnId) {
    const finalizedId = currentTurnId;
    const msg = conversationStore.get(finalizedId);
    if (msg) {
      msg.status = "completed";
      msg.isFinal = true;
      renderTurn(finalizedId);
      if (historySidebar) historySidebar.persistTurn(msg);
      if (wasAutoReply) {
        finalizedAutoGuestId = finalizedId;
      } else if (!simulMode && assistantMode === "suggest" && msg.speaker !== "staff") {
        finalizedGuestMsgForSuggest = { ...msg };
      }

      // Remember recently completed half-populated turns so late-arriving
      // inputTranscription (or outputTranscription after a stall timeout)
      // reconciles back onto the same bubble instead of creating an orphan card.
      if (!simulMode && !wasAutoReply) {
        const hasOrig = Boolean(msg.originalText && msg.originalText.trim());
        const hasTrans = Boolean(msg.translatedText && msg.translatedText.trim());
        if (hasTrans && !hasOrig) {
          lastFinalizedMissingInput = {
            turnId: finalizedId,
            atMs: performance.now(),
            accumulator: new TranscriptAccumulator(),
          };
        } else if (hasOrig && !hasTrans) {
          lastFinalizedMissingOutput = {
            turnId: finalizedId,
            atMs: performance.now(),
          };
        }
      }
    }
  }
  if (currentAutoReplyTurnId) {
    finalizedAutoReplyId = currentAutoReplyTurnId;
    const replyMsg = conversationStore.get(finalizedAutoReplyId);
    if (replyMsg) {
      replyMsg.status = "completed";
      replyMsg.isFinal = true;
      renderTurn(finalizedAutoReplyId);
      if (historySidebar) historySidebar.persistTurn(replyMsg);
    }
    currentAutoReplyTurnId = null;
  }
  pendingAutoKbSources = [];
  currentTurnId = null;
  inputAccumulator.reset();
  outputAccumulator.reset();
  hasOutputTranscriptionInTurn = false;
  sawInputInTurn = false;
  refreshSessionStatus();

  if (finalizedGuestMsgForSuggest) {
    requestAiSuggestionForTurn(finalizedGuestMsgForSuggest);
  }
  if (wasAutoReply) {
    if (finalizedAutoGuestId) {
      const gMsg = conversationStore.get(finalizedAutoGuestId);
      if (gMsg && gMsg.originalText && !gMsg.translatedText) {
        enrichAutoTurnVietnamese(finalizedAutoGuestId, "translatedText", gMsg.originalText);
      }
    }
    if (finalizedAutoReplyId) {
      const rMsg = conversationStore.get(finalizedAutoReplyId);
      if (rMsg && rMsg.translatedText && !rMsg.originalText) {
        enrichAutoTurnVietnamese(finalizedAutoReplyId, "originalText", rMsg.translatedText);
      }
    }
  }
}

function flashSimulTargetSkipped() {
  simulSkippedTarget = true;
  if (simulSkippedTimer) clearTimeout(simulSkippedTimer);
  refreshSessionStatus();
  simulSkippedTimer = setTimeout(() => {
    simulSkippedTarget = false;
    simulSkippedTimer = null;
    refreshSessionStatus();
  }, 4500);
}

function resetSimulIdleTimer() {
  if (!simulMode) return;
  if (simulIdleTimer) clearTimeout(simulIdleTimer);
  simulIdleTimer = setTimeout(() => {
    simulIdleTimer = null;
    const skipped = sawInputInTurn && !hasOutputTranscriptionInTurn;
    finalizeTurn();
    if (skipped) flashSimulTargetSkipped();
  }, SIMUL_IDLE_MS);
}

// Helper function to clean spaces between CJK characters
function cleanCJKSpaces(text) {
  const cjkPattern = /[\u3000-\u303f\u3040-\u309f\u30a0-\u30ff\u4e00-\u9faf\uff00-\uffef]/;
  return text.replace(/(\S)\s+(?=\S)/g, (match, char1) => {
    const nextCharMatch = text.match(new RegExp(char1 + '\\s+(.)', 'g'));
    if (nextCharMatch && nextCharMatch.length > 0) {
      const char2 = nextCharMatch[0].slice(-1);
      if (cjkPattern.test(char1) && cjkPattern.test(char2)) {
        return char1;
      }
    }
    return match;
  });
}

function updateConnectionStatus(status) {
  wsConnectionStatus = status;
  const pill = document.getElementById("connectionStatusPill");
  if (status === "connected") {
    statusIndicator.classList.remove("disconnected", "connecting");
    if (pill) {
      pill.classList.remove("is-disconnected", "is-connecting");
      pill.hidden = true;
    }
    statusText.textContent = "";
    dismissFlashToast("ws-disconnected");
  } else if (status === "connecting") {
    statusIndicator.classList.remove("disconnected");
    statusIndicator.classList.add("connecting");
    if (pill) {
      pill.hidden = false;
      pill.classList.remove("is-disconnected");
      pill.classList.add("is-connecting");
    }
    statusText.textContent = "Đang kết nối…";
  } else {
    statusIndicator.classList.add("disconnected");
    statusIndicator.classList.remove("connecting");
    if (pill) {
      pill.hidden = false;
      pill.classList.add("is-disconnected");
      pill.classList.remove("is-connecting");
    }
    statusText.textContent = "Mất kết nối";
    showFlashError({
      key: "ws-disconnected",
      title: "Mất kết nối máy chủ",
      message: "Đang tự động thử kết nối lại sau 5 giây…",
      tone: "error",
      actionLabel: "Kết nối lại",
      onAction: () => {
        if (wsConnectionStatus === "disconnected") {
          updateConnectionStatus("connecting");
          connectWebsocket();
        }
      },
    });
  }
  refreshSessionStatus();
}

let activeToastEl = null;
let activeToastTimer = null;
const flashToastStack = document.getElementById("flashToastStack");
const activeFlashToasts = new Map(); // key -> element

function dismissFlashToast(keyOrEl) {
  const el = typeof keyOrEl === "string" ? activeFlashToasts.get(keyOrEl) : keyOrEl;
  if (!el || el.classList.contains("is-closing")) return;
  el.classList.remove("is-open");
  el.classList.add("is-closing");
  for (const [k, v] of activeFlashToasts.entries()) {
    if (v === el) activeFlashToasts.delete(k);
  }
  setTimeout(() => {
    if (el.parentNode) el.remove();
  }, 260);
}

function showFlashError({
  key = null,
  title = "Thông báo lỗi",
  message = "",
  tone = "error",
  actionLabel = "",
  onAction = null,
} = {}) {
  if (!flashToastStack || !message) return null;
  const toastKey = key || `err-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  let el = activeFlashToasts.get(toastKey);
  if (el) {
    const titleEl = el.querySelector(".flash-toast-title");
    const msgEl = el.querySelector(".flash-toast-msg");
    if (titleEl) titleEl.textContent = title;
    if (msgEl) msgEl.textContent = message;
    el.dataset.tone = tone;
    return el;
  }

  el = document.createElement("div");
  el.className = "flash-toast";
  el.dataset.tone = tone;
  el.setAttribute("role", "alert");

  const icoSvg =
    tone === "warn"
      ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>'
      : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg>';

  el.innerHTML = `
    <span class="flash-toast-ico" aria-hidden="true">${icoSvg}</span>
    <div class="flash-toast-body">
      <strong class="flash-toast-title"></strong>
      <p class="flash-toast-msg"></p>
      <div class="flash-toast-actions"></div>
    </div>
    <button type="button" class="flash-toast-close" aria-label="Đóng thông báo" title="Đóng">✕</button>
  `;
  el.querySelector(".flash-toast-title").textContent = title;
  el.querySelector(".flash-toast-msg").textContent = message;

  const actionsEl = el.querySelector(".flash-toast-actions");
  if (actionLabel && typeof onAction === "function") {
    const actBtn = document.createElement("button");
    actBtn.type = "button";
    actBtn.className = "flash-toast-action-btn";
    actBtn.textContent = actionLabel;
    actBtn.addEventListener("click", () => onAction());
    actionsEl.appendChild(actBtn);
  } else {
    actionsEl.hidden = true;
  }

  el.querySelector(".flash-toast-close").addEventListener("click", () => {
    dismissFlashToast(el);
  });

  activeFlashToasts.set(toastKey, el);
  flashToastStack.appendChild(el);
  requestAnimationFrame(() => {
    el.classList.add("is-open");
  });
  return el;
}

function addSystemMessage(text, opts = {}) {
  if (!text) return null;
  const isErrorLike =
    opts.isError === true ||
    /lỗi|không thể|mất kết nối|quota|hạn mức|chưa cấu hình|error|failed/i.test(text);
  if (isErrorLike) {
    return showFlashError({
      key: opts.key || null,
      title: opts.title || "Thông báo lỗi",
      message: text,
      tone: opts.tone || "error",
      actionLabel: opts.actionLabel || "",
      onAction: opts.onAction || null,
    });
  }
  if (activeToastTimer) {
    clearTimeout(activeToastTimer);
    activeToastTimer = null;
  }
  if (!activeToastEl) {
    activeToastEl = document.createElement("div");
    activeToastEl.className = "stage-toast";
    activeToastEl.setAttribute("role", "status");
    activeToastEl.setAttribute("aria-live", "polite");
    const stage = document.querySelector(".conversation-stage") || document.body;
    stage.appendChild(activeToastEl);
  }
  activeToastEl.textContent = text;
  activeToastEl.classList.add("is-visible");
  activeToastTimer = setTimeout(() => {
    activeToastTimer = null;
    if (activeToastEl) activeToastEl.classList.remove("is-visible");
  }, 2800);
  return activeToastEl;
}

if (reconnectBtn) {
  reconnectBtn.addEventListener("click", () => {
    if (wsConnectionStatus === "disconnected") {
      updateConnectionStatus("connecting");
      connectWebsocket();
    }
  });
}

// WebSocket handlers
function connectWebsocket() {
  const ws_url = getWebSocketUrl();
  const socket = new WebSocket(ws_url);
  websocket = socket;

  socket.onopen = function () {
    updateConnectionStatus("connected");
    overlayChannel.postMessage({ type: "connected" });
    startAudioButton.disabled = startingAudio;
    pttToggle.disabled = false;
    // First message carries the browser's Live session settings.
    activeVoiceSettings = getVoiceSettings();
    const chosenModel = getActiveModeModel();
    activeSessionModel = chosenModel || (simulMode ? window._simulModelName : window._modelName) || "";
    activePausePreset = getPausePreset();
    activeManualVad = Boolean(pttMode && !simulMode);
    activeSessionAssistantMode = simulMode ? "human" : assistantMode;
    pttActivityOpen = false;
    const setupPayload = {
      glossary: getGlossary(),
      ...activeVoiceSettings,
      assistantMode: activeSessionAssistantMode,
    };
    if (chosenModel) setupPayload.model = chosenModel;
    if (activePausePreset) setupPayload.pausePreset = activePausePreset;
    if (activeManualVad) setupPayload.manualVad = true;
    if (isAutoConversation() && detectedGuestLang && detectedGuestLang.code) {
      if (guestLangLocked) {
        setupPayload.lockedGuestLang = detectedGuestLang.code;
      } else {
        setupPayload.initialGuestLang = detectedGuestLang.code;
      }
    }
    socket.send(JSON.stringify(setupPayload));
  };

  socket.onmessage = function (event) {
    const serverMsg = JSON.parse(event.data);

    if (serverMsg.textError) {
      addSystemMessage(serverMsg.textError);
    }

    if (serverMsg.kbLookup) {
      const docs = (serverMsg.kbLookup.docs || []).map((d) => d.title).filter(Boolean);
      const scens = (serverMsg.kbLookup.scenarios || []).map((s) => s.name).filter(Boolean);
      const uniqueSources = [...new Set([...docs, ...scens])].slice(0, 3);
      if (uniqueSources.length) {
        pendingAutoKbSources = [...new Set([...pendingAutoKbSources, ...uniqueSources])].slice(0, 3);
      }
      addSystemMessage(
        docs.length
          ? `AI đang tra cứu: ${docs[0].slice(0, 56)}`
          : `AI đang tra cứu tài liệu (${serverMsg.kbLookup.query || "Bảo Hành One"})…`
      );
      if (currentAutoReplyTurnId) {
        conversationStore.upsert(currentAutoReplyTurnId, { kbSources: pendingAutoKbSources });
        renderTurn(currentAutoReplyTurnId);
      }
      if (!simulMode) armConvoTurnWatchdog(CONVO_OUTPUT_STALL_TIMEOUT_MS);
    }

    if (serverMsg.detectedGuestLang && serverMsg.detectedGuestLang.code) {
      const prevCode = detectedGuestLang && detectedGuestLang.code;
      const next = serverMsg.detectedGuestLang;
      detectedGuestLang = { code: next.code, name: next.name || next.code };
      guestLangLocked = Boolean(next.locked);
      syncAutoDetectUi();
      refreshSessionStatus();
      if (guestConnect) guestConnect.publishDetectedGuestLang(next.code);
      if (prevCode && prevCode !== next.code) {
        addSystemMessage(`Đã chuyển ngôn ngữ khách sang ${detectedGuestLang.name}`);
      }
    }

    // Handle input transcription (spoken words) — updates the unified active turn
    if (serverMsg.inputTranscription && serverMsg.inputTranscription.text) {
      const transcriptionText = serverMsg.inputTranscription.text;
      const isFinished = Boolean(serverMsg.inputTranscription.finished);

      // If Gemini delivered inputTranscription slightly AFTER turnComplete on a
      // turn that had only translatedText, attach it back to that same card.
      if (
        !currentTurnId &&
        lastFinalizedMissingInput &&
        performance.now() - lastFinalizedMissingInput.atMs <= LATE_INPUT_ATTACH_WINDOW_MS
      ) {
        const late = lastFinalizedMissingInput;
        const targetMsg = conversationStore.get(late.turnId);
        if (targetMsg) {
          const fullLate = late.accumulator.feed(transcriptionText, isFinished);
          const renderedLate = applyDisplayMap(cleanCJKSpaces(fullLate));
          conversationStore.upsert(late.turnId, {
            originalText: renderedLate,
          });
          renderTurn(late.turnId);
          if (historySidebar) historySidebar.persistTurn(conversationStore.get(late.turnId));
          if (isFinished) lastFinalizedMissingInput = null;
          return;
        }
        lastFinalizedMissingInput = null;
      }
      lastFinalizedMissingInput = null;
      lastFinalizedMissingOutput = null;

      sawInputInTurn = true;
      const fullInput = inputAccumulator.feed(transcriptionText, isFinished);
      const renderedInput = applyDisplayMap(cleanCJKSpaces(fullInput));

      const turnId = ensureActiveTurn();
      const existingMsg = conversationStore.get(turnId);
      if (isKbAutoReplyActive()) {
        conversationStore.upsert(turnId, {
          speaker: "guest",
          speakerManual: true,
          originalText: renderedInput,
          status: isFinished ? "completed" : "transcribing",
          isFinal: isFinished,
        });
        renderTurn(turnId);
        refreshSessionStatus();
        armConvoTurnWatchdog(CONVO_STALL_TIMEOUT_MS);
      } else {
        const nextStatus = isFinished && !(existingMsg && existingMsg.translatedText)
          ? "translating"
          : (existingMsg && existingMsg.translatedText ? "translating" : "transcribing");

        conversationStore.upsert(turnId, {
          originalText: renderedInput,
          status: nextStatus,
        });
        renderTurn(turnId);
        refreshSessionStatus();

        if (simulMode && isFinished && fullInput.length >= 260) {
          finalizeTurn();
        } else if (!simulMode) {
          if (nextStatus === "transcribing") {
            scheduleConvoTranslatingState(turnId);
          } else if (convoPauseTimer) {
            clearTimeout(convoPauseTimer);
            convoPauseTimer = null;
          }
          armConvoTurnWatchdog(CONVO_STALL_TIMEOUT_MS);
        }
      }
      resetSimulIdleTimer();
    }

    // Handle output transcription (translated speech) — attaches to the SAME turn
    if (serverMsg.outputTranscription && serverMsg.outputTranscription.text) {
      lastFinalizedMissingInput = null;
      if (convoPauseTimer) { clearTimeout(convoPauseTimer); convoPauseTimer = null; }
      const transcriptionText = serverMsg.outputTranscription.text;
      const isFinished = Boolean(serverMsg.outputTranscription.finished);
      hasOutputTranscriptionInTurn = true;
      if (simulSkippedTarget) {
        simulSkippedTarget = false;
        if (simulSkippedTimer) { clearTimeout(simulSkippedTimer); simulSkippedTimer = null; }
        refreshSessionStatus();
      }

      // If a slow translation arrived right after the watchdog closed an
      // originalText-only turn, re-open that turn so source & translation stay paired.
      if (
        !currentTurnId &&
        lastFinalizedMissingOutput &&
        performance.now() - lastFinalizedMissingOutput.atMs <= LATE_OUTPUT_ATTACH_WINDOW_MS &&
        conversationStore.get(lastFinalizedMissingOutput.turnId)
      ) {
        currentTurnId = lastFinalizedMissingOutput.turnId;
      }
      lastFinalizedMissingOutput = null;

      const fullOutput = outputAccumulator.feed(transcriptionText, isFinished);
      const renderedOutput = applyDisplayMap(fullOutput);

      if (isKbAutoReplyActive()) {
        if (!currentAutoReplyTurnId) {
          currentAutoReplyTurnId = `auto-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        }
        const replyTurnId = currentAutoReplyTurnId;
        const staffLang = getStaffLangCode();
        const guestLang = getGuestLangCode();
        const isViOutput = staffLang === "vi" && /[ăâđêôơưĂÂĐÊÔƠƯ\u1ea0-\u1ef9]/.test(renderedOutput);
        conversationStore.upsert(replyTurnId, {
          turnId: replyTurnId,
          speaker: "staff",
          speakerManual: true,
          aiAutoReply: true,
          kbSources: pendingAutoKbSources,
          originalText: isViOutput ? renderedOutput : "",
          translatedText: renderedOutput,
          sourceLanguage: staffLang,
          targetLanguage: guestLang,
          timestamp: (conversationStore.get(replyTurnId) && conversationStore.get(replyTurnId).timestamp) || Date.now(),
          status: isFinished ? "completed" : "translating",
          isFinal: isFinished,
        });
        renderTurn(replyTurnId);
        refreshSessionStatus();
        armConvoTurnWatchdog(CONVO_OUTPUT_STALL_TIMEOUT_MS);
      } else {
        const turnId = ensureActiveTurn();
        conversationStore.upsert(turnId, {
          translatedText: renderedOutput,
          status: isFinished ? "completed" : "translating",
          isFinal: isFinished,
        });
        renderTurn(turnId);
        refreshSessionStatus();
        if (!simulMode) {
          armConvoTurnWatchdog(CONVO_OUTPUT_STALL_TIMEOUT_MS);
        }
      }

      overlayChannel.postMessage({
        type: "outputTranscription",
        text: renderedOutput,
        finished: isFinished,
      });
      if (simulMode && isFinished && fullOutput.length >= 260) {
        finalizeTurn();
      }
      resetSimulIdleTimer();
    }

    // Speaker resumed talking while an earlier model turn was playing: flush
    // queued audio immediately so old speech stops talking over the user.
    if (serverMsg.interrupted === true) {
      flushPlaybackBuffer();
      finalizeTurn();
      overlayChannel.postMessage({ type: "turnComplete" });
      refreshSessionStatus();
      return;
    }

    // Handle content events (text or audio)
    if (serverMsg.content && serverMsg.content.parts) {
      const parts = serverMsg.content.parts;

      for (const part of parts) {
        if (part.inlineData) {
          const mimeType = part.inlineData.mimeType;
          const data = part.inlineData.data;
          if (mimeType && mimeType.startsWith("audio/pcm")) {
            const pcmBuffer = base64ToArray(data);
            let audioTargetTurnId;
            if (isKbAutoReplyActive()) {
              if (!currentAutoReplyTurnId) {
                currentAutoReplyTurnId = `auto-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
                conversationStore.upsert(currentAutoReplyTurnId, {
                  turnId: currentAutoReplyTurnId,
                  speaker: "staff",
                  speakerManual: true,
                  aiAutoReply: true,
                  kbSources: pendingAutoKbSources,
                  sourceLanguage: getStaffLangCode(),
                  targetLanguage: getGuestLangCode(),
                  timestamp: Date.now(),
                  status: "translating",
                });
              }
              audioTargetTurnId = currentAutoReplyTurnId;
            } else {
              audioTargetTurnId = ensureActiveTurn();
            }
            conversationStore.appendAudio(audioTargetTurnId, pcmBuffer);
            if (!simulMode) armConvoTurnWatchdog(CONVO_OUTPUT_STALL_TIMEOUT_MS);
            // Muted output drops live playout rather than queuing into the ring
            // buffer, while keeping cached PCM for manual replay button clicks.
            if (audioPlayerNode && !outputMuted) {
              audioPlayerNode.port.postMessage(pcmBuffer);
              noteOutputAudioChunk(pcmBuffer.byteLength);
            }
          }
        }

        if (part.text) {
          if (part.thought) continue;
          if (!serverMsg.partial && hasOutputTranscriptionInTurn) continue;

          const turnId = ensureActiveTurn();
          const existingMsg = conversationStore.get(turnId);
          const nextText = ((existingMsg && existingMsg.translatedText) || "") + part.text;
          conversationStore.upsert(turnId, {
            translatedText: applyDisplayMap(nextText),
            status: "translating",
          });
          renderTurn(turnId);
        }
      }
    }

    // Process turnComplete AFTER transcription/content fields on the same
    // envelope so trailing chunks or flushed glossary tails are never dropped.
    if (serverMsg.turnComplete === true) {
      if (simulIdleTimer) { clearTimeout(simulIdleTimer); simulIdleTimer = null; }
      finalizeTurn();
      overlayChannel.postMessage({ type: "turnComplete" });
    }
  };

  socket.onclose = function () {
    if (simulIdleTimer) { clearTimeout(simulIdleTimer); simulIdleTimer = null; }
    clearConvoTimers();
    updateConnectionStatus("disconnected");
    overlayChannel.postMessage({ type: "disconnected" });
    startAudioButton.disabled = true;
    pttToggle.disabled = true;
    setTimeout(() => {
      if (websocket === socket && (!window.LiveTranslatorAuth || window.LiveTranslatorAuth.isAuthenticated())) {
        connectWebsocket();
      }
    }, 5000);
  };

  socket.onerror = function () {
    updateConnectionStatus("disconnected");
  };
}
// Initial connectWebsocket() is triggered once authentication is verified (see auth bootstrap below).

function flushPlaybackBuffer() {
  if (audioPlayerNode) {
    audioPlayerNode.port.postMessage({ command: "endOfAudio" });
  }
  playoutEndMs = 0;
  if (playoutDoneTimer) {
    clearTimeout(playoutDoneTimer);
    playoutDoneTimer = null;
  }
}

function isAutoConversation() {
  return (
    !simulMode &&
    (sourceLangSelect.value === autoDetectCode ||
      targetLangSelect.value === autoDetectCode)
  );
}

function shortLanguageLabel(fullName) {
  if (!fullName) return "";
  return fullName.replace(/\s*\([^)]*\)\s*$/, "").trim() || fullName;
}

function syncAutoDetectUi() {
  const srcTrigger = document.getElementById("sourceLangTrigger");
  const tgtTrigger = document.getElementById("targetLangTrigger");
  const srcIsAuto = !simulMode && sourceLangSelect.value === autoDetectCode;
  const tgtIsAuto = !simulMode && targetLangSelect.value === autoDetectCode;
  const showLock = Boolean((srcIsAuto || tgtIsAuto) && detectedGuestLang);
  if (guestActions) guestActions.hidden = !showLock;

  if (srcTrigger) {
    if (srcIsAuto && detectedGuestLang) {
      srcTrigger.textContent = `Auto · ${shortLanguageLabel(detectedGuestLang.name)}`;
      srcTrigger.title = `Detected guest language: ${detectedGuestLang.name}`;
      srcTrigger.classList.add("is-auto-detected");
    } else {
      if (srcIsAuto) srcTrigger.textContent = autoDetectLabel;
      srcTrigger.removeAttribute("title");
      srcTrigger.classList.remove("is-auto-detected");
    }
  }

  if (tgtTrigger) {
    if (tgtIsAuto && detectedGuestLang) {
      tgtTrigger.textContent = `Auto · ${shortLanguageLabel(detectedGuestLang.name)}`;
      tgtTrigger.title = `Detected guest language: ${detectedGuestLang.name}`;
      tgtTrigger.classList.add("is-auto-detected");
    } else {
      if (tgtIsAuto) tgtTrigger.textContent = autoDetectLabel;
      tgtTrigger.removeAttribute("title");
      tgtTrigger.classList.remove("is-auto-detected");
    }
  }

  if (guestLangLockBtn) {
    const showLock = Boolean((srcIsAuto || tgtIsAuto) && detectedGuestLang);
    guestLangLockBtn.classList.toggle("hidden", !showLock);
    guestLangLockBtn.classList.toggle("is-locked", guestLangLocked);
    guestLangLockBtn.setAttribute("aria-pressed", String(guestLangLocked));
    if (detectedGuestLang) {
      guestLangLockBtn.title = guestLangLocked
        ? `Locked to ${detectedGuestLang.name} — click to unlock dynamic Auto-detect`
        : `Following guest language (${detectedGuestLang.name}) — click to lock`;
      guestLangLockBtn.setAttribute("aria-label", guestLangLocked ? "Unlock guest language" : "Lock guest language");
    }
  }
}

if (guestLangLockBtn) {
  guestLangLockBtn.addEventListener("click", () => {
    if (!isAutoConversation() || !detectedGuestLang) return;
    guestLangLocked = !guestLangLocked;
    syncAutoDetectUi();
    addSystemMessage(
      guestLangLocked
        ? `Đã khóa ngôn ngữ khách: ${displayLanguageName(detectedGuestLang.name)}`
        : "Đã mở khóa — tự động nhận diện ngôn ngữ khách"
    );
    reconnectWithNewLanguage({ preserveMessages: true });
  });
}

if (newGuestBtn) {
  newGuestBtn.addEventListener("click", () => {
    if (!isAutoConversation()) return;
    detectedGuestLang = null;
    guestLangLocked = false;
    syncAutoDetectUi();
    reconnectWithNewLanguage({ preserveMessages: true });
  });
}

function reconnectWithNewLanguage({ preserveMessages = false } = {}) {
  sessionId = "demo-session-" + Math.random().toString(36).substring(7);
  pttActivityOpen = false;
  finalizeTurn();
  if (!preserveMessages) {
    detectedGuestLang = null;
    guestLangLocked = false;
    syncAutoDetectUi();
  }
  flushPlaybackBuffer();
  updateConnectionStatus("connecting");
  startAudioButton.disabled = true;
  pttToggle.disabled = true;
  if (websocket) {
    websocket.onopen = null;
    websocket.onmessage = null;
    websocket.onclose = null;
    websocket.onerror = null;
    websocket.close();
  }
  if (!preserveMessages) {
    clearConversationFeed();
    if (historySidebar) historySidebar.resetToNewDraft();
  }
  if (guestConnect) guestConnect.publishSettings();
  connectWebsocket();
}

function base64ToArray(base64) {
  let standardBase64 = base64.replace(/-/g, '+').replace(/_/g, '/');
  while (standardBase64.length % 4) standardBase64 += '=';
  const binaryString = window.atob(standardBase64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = binaryString.charCodeAt(i);
  return bytes.buffer;
}

/**
 * Audio handling
 */

// Hard ceiling on how long the "Starting audio" overlay may stay up. Mic
// startup can hang rather than reject (a suspended AudioContext in an occluded
// window, a wedged device), and a stuck overlay blocks the whole UI — so it
// always comes down, with an error the user can act on.
const AUDIO_START_WATCHDOG_MS = 15000;
const AUDIO_WARMUP_MS = 350;

// Pre-warm RNNoise WASM assets in browser HTTP cache so enabling AI noise
// suppression adds zero network delay when the user clicks the mic button.
if (typeof window !== "undefined") {
  const preloadNoiseAssets = () => {
    if (!getAiNoiseSuppression()) return;
    fetch("/static/vendor/rnnoise.wasm", { cache: "force-cache" }).catch(() => {});
    fetch("/static/vendor/rnnoise.js", { cache: "force-cache" }).catch(() => {});
  };
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(preloadNoiseAssets, { timeout: 2500 });
  } else {
    setTimeout(preloadNoiseAssets, 800);
  }
}

function noteOutputAudioChunk(byteLength) {
  const durationMs = (byteLength / 2 / 24000) * 1000;
  const now = performance.now();
  const wasPlaying = now < playoutEndMs;
  playoutEndMs = Math.max(now, playoutEndMs) + durationMs;
  if (!wasPlaying) refreshSessionStatus();
  if (playoutDoneTimer) clearTimeout(playoutDoneTimer);
  playoutDoneTimer = setTimeout(() => {
    playoutDoneTimer = null;
    refreshSessionStatus();
  }, Math.max(40, playoutEndMs - now + 40));
}

function startAudio() {
  // Release any modal-only preview stream before opening the 16kHz recorder so
  // exclusive Windows drivers are never contested.
  if (!micStream) micMonitor.detach();
  const inputPrefs = getPriority(AUDIO_INPUT_KEY);
  const outputPrefs = getPriority(AUDIO_OUTPUT_KEY);
  startAudioButton.classList.add("is-starting");
  startingAudio = true;
  lastAudioError = "";
  refreshSessionStatus();

  let settled = false;

  function finishAudioStart(errMsg) {
    if (settled) return;
    settled = true;
    clearTimeout(watchdog);
    startAudioButton.classList.remove("is-starting");
    startingAudio = false;
    if (errMsg) {
      // Leave the app usable and let Start be clicked again.
      audioInitialized = false;
      is_audio = false;
      micRunning = false;
      micMuted = false;
      lastAudioError = errMsg;
      showFlashError({
        key: "audio-error",
        title: "Lỗi âm thanh / Micro",
        message: errMsg,
        tone: "error",
      });
      updateAudioControls();
      startAudioButton.disabled = false;
      refreshSessionStatus();
      return;
    }
    lastAudioError = "";
    dismissFlashToast("audio-error");
    // Either way there is now playback to silence, so the speaker button
    // appears — push-to-talk already owns the microphone, but not the output.
    if (pttMode) {
      is_audio = false;
    } else {
      // The mic is live, so the button turns into the microphone toggle.
      micRunning = true;
    }
    updateAudioControls();
    startAudioButton.disabled = false;
    refreshSessionStatus();
  }

  const watchdog = setTimeout(
    () => finishAudioStart("timed out starting the microphone. Click Start to retry."),
    AUDIO_START_WATCHDOG_MS
  );

  startAudioPlayerWorklet(outputPrefs).then(([node, ctx, sinkId, gain]) => {
    audioPlayerNode = node;
    audioPlayerContext = ctx;
    activeOutputDeviceId = sinkId;
    audioPlayerGain = gain;
    ctx.addEventListener("statechange", refreshSessionStatus);
    // A fresh gain node starts at 1, so a mute set before this resolved (or
    // carried over from the previous player) has to be re-applied.
    applyOutputGain();
  }).catch((err) => {
    // Playback is not fatal — transcripts still work without audio out.
    console.error("Audio player failed to start:", err);
  });

  startAudioRecorderWorklet(audioRecorderHandler, inputPrefs, {
    aiNoiseSuppression: getAiNoiseSuppression(),
  }).then(([node, ctx, stream]) => {
    audioRecorderNode = node;
    audioRecorderContext = ctx;
    micStream = stream;
    activeInputDeviceId = inputDeviceIdOf(stream);
    healInputPriority(stream);
    ctx.addEventListener("statechange", refreshSessionStatus);
    attachActiveMicMonitor();
    clearTimeout(watchdog);
    setTimeout(() => finishAudioStart(null), AUDIO_WARMUP_MS);
  }).catch((err) => {
    console.error("Audio recorder failed to start:", err);
    finishAudioStart(err && err.name ? `${err.name} — ${err.message}` : String(err));
  });
}

// iOS drops audio contexts to "suspended"/"interrupted" on interruptions (and
// sometimes right after creation). Resume both on any user gesture / when the
// tab becomes visible again, so mic capture and playback keep working.
function resumeAudioContexts() {
  for (const ctx of [audioRecorderContext, audioPlayerContext]) {
    if (ctx && ctx.state === "suspended") {
      ctx.resume().then(refreshSessionStatus).catch(() => {});
    }
  }
}
["touchend", "mousedown", "keydown"].forEach((ev) =>
  document.addEventListener(ev, resumeAudioContexts, { passive: true })
);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) resumeAudioContexts();
});

const startAudioButton = document.getElementById("startAudioButton");
const outputMuteButton = document.getElementById("outputMuteButton");
const pttToggle = document.getElementById("pttToggle");
const simulToggle = document.getElementById("simulToggle");

simulToggle.checked = simulMode;

function updateGlossarySimulNote() {
  const glossarySimulNote = document.getElementById("glossarySimulNote");
  if (!glossarySimulNote) return;
  if (!simulMode) {
    glossarySimulNote.style.display = "none";
    return;
  }
  glossarySimulNote.style.display = "";
  const model = getSimulModel() || window._simulModelName || "gemini-4-live-translate";
  if (simulGlossaryModels.has(model)) {
    glossarySimulNote.classList.add("is-supported");
    glossarySimulNote.innerHTML =
      `<strong>Chế độ Dịch đuổi (Thông minh):</strong> Bảng thuật ngữ áp dụng cho cả giọng đọc lẫn chữ hiển thị.`;
  } else {
    glossarySimulNote.classList.remove("is-supported");
    glossarySimulNote.innerHTML =
      `<strong>Chế độ Dịch đuổi (Cơ bản):</strong> Chế độ này chỉ thay thế chữ hiển thị, chưa áp dụng thuật ngữ cho giọng đọc.`;
  }
}

function applySimulUi() {
  const autoDetectLabel = document.getElementById("autoDetectLabel");
  const sourceLangWrapper = document.getElementById("sourceLangWrapper");
  const bidiIcon = document.getElementById("bidiIcon");
  if (simulMode) {
    sourceLangWrapper.style.display = "none";
    autoDetectLabel.style.display = "";
  } else {
    sourceLangWrapper.style.display = "";
    autoDetectLabel.style.display = "none";
  }
  bidiIcon.style.display = simulMode ? "none" : "";
  updateGlossarySimulNote();
  updateModelBadges();
  syncVoiceSettings();
  syncAutoDetectUi();
  syncAssistantModeUi();
  if (historySidebar) historySidebar.syncMode(simulMode);
}
applySimulUi();

simulToggle.addEventListener("change", () => {
  simulMode = simulToggle.checked;
  localStorage.setItem(SIMUL_KEY, simulMode ? "true" : "false");
  // The two modes are mutually exclusive and there is nothing else to fall
  // back to, so turning Simul off returns you to a conversation.
  convoMode = !simulMode;
  rebuildTargetDropdown();
  // Turning Simul off brings a one-way target back opposite a source that was
  // hidden while it was on, so this is where the two most often collide.
  separateLanguages(sourceLangSelect, null);
  applySimulUi();
  reconnectWithNewLanguage();
});

function initAudioIfNeeded() {
  if (audioInitialized) return;
  audioInitialized = true;
  startAudio();
}

function getLanguageNames() {
  const src = document.getElementById("sourceLangTrigger").textContent;
  const tgt = document.getElementById("targetLangTrigger").textContent;
  return { src, tgt };
}

/**
 * One-line description of what the session about to open will do.
 *
 * Simul auto-detects the source language, so naming the source dropdown there
 * would be a lie — that dropdown is hidden in Simul precisely because its value
 * is ignored. Conversation goes both ways, so it gets no arrow direction.
 */
function sessionDescription() {
  const { src, tgt } = getLanguageNames();
  return simulMode
    ? `Any language → ${tgt} (Simultaneous)`
    : `${src} ⇄ ${tgt} (Conversation)`;
}

// Ramp constant for the output mute, in seconds. This is setTargetAtTime's
// time constant, so the audible settle is roughly three times it: fast enough
// to feel instant, slow enough that cutting a waveform mid-cycle — which is
// what a mute reached for mid-sentence always does — is not heard as a click.
const OUTPUT_MUTE_RAMP_SEC = 0.015;
// Leaves the ramp time to finish before the queued audio is dropped, so a mute
// lands as a short fade rather than as a cut.
const OUTPUT_FLUSH_DELAY_MS = 80;
let outputFlushTimer = null;

/** Push `outputMuted` onto the gain node, if a player is up yet. */
function applyOutputGain() {
  if (!audioPlayerGain || !audioPlayerContext) return;
  const t = audioPlayerContext.currentTime;
  audioPlayerGain.gain.cancelScheduledValues(t);
  audioPlayerGain.gain.setTargetAtTime(outputMuted ? 0 : 1, t, OUTPUT_MUTE_RAMP_SEC);
}

function setOutputMuted(muted) {
  outputMuted = muted;
  applyOutputGain();
  clearTimeout(outputFlushTimer);
  if (muted) {
    playoutEndMs = 0;
    if (playoutDoneTimer) { clearTimeout(playoutDoneTimer); playoutDoneTimer = null; }
    // Whatever is already queued is unwanted too, so drop it once the fade has
    // played. Arriving chunks are refused from here on, so the worklet's buffer
    // stays empty for as long as the mute lasts.
    outputFlushTimer = setTimeout(() => {
      if (audioPlayerNode) audioPlayerNode.port.postMessage({ command: "endOfAudio" });
    }, OUTPUT_FLUSH_DELAY_MS);
  }
  updateAudioControls();
  updateSpeakerNote();
  refreshSessionStatus();
}

/**
 * Paint both audio controls from the current state.
 *
 * The Start button doubles as the microphone control once audio is running: in
 * always-on mode there is nothing else left to click, and a mic that cannot be
 * silenced is a hazard in a room left connected. The speaker button sits next
 * to it and answers a different question, so it is always live: before Start,
 * after it, and in push-to-talk, where the microphone is the Start button's
 * job and the output is all that is left to mute.
 *
 * The labels say what is *on* rather than what a click would do: with two
 * near-identical buttons side by side, "Mute" does not say mute what. Icon and
 * colour carry the state; aria-pressed and the tooltip carry the action.
 */
const startAudioLabel = document.getElementById("startAudioLabel");
const micMuteDockBtn = document.getElementById("micMuteDockBtn");
const stopSessionBtn = document.getElementById("stopSessionBtn");
const livePillDock = document.getElementById("livePillDock");
const modeCardContinuous = document.getElementById("modeCardContinuous");
const modeCardPtt = document.getElementById("modeCardPtt");
const settingsSimulMirror = document.getElementById("settingsSimulMirror");
const settingsAutoSpeakMirror = document.getElementById("settingsAutoSpeakMirror");

function setStartOrbLabel(text, { hideCaption = false } = {}) {
  if (startAudioLabel) {
    startAudioLabel.textContent = hideCaption ? "" : text;
    startAudioLabel.hidden = Boolean(hideCaption || !text);
  }
  startAudioButton.setAttribute("aria-label", text);
}

function syncSettingsMirrors() {
  if (modeCardContinuous) {
    modeCardContinuous.classList.toggle("active", !pttMode);
    modeCardContinuous.setAttribute("aria-pressed", String(!pttMode));
  }
  if (modeCardPtt) {
    modeCardPtt.classList.toggle("active", pttMode);
    modeCardPtt.setAttribute("aria-pressed", String(pttMode));
  }
  if (settingsSimulMirror) settingsSimulMirror.checked = simulMode;
  if (settingsAutoSpeakMirror) settingsAutoSpeakMirror.checked = !outputMuted;
}

function updateAudioControls() {
  if (outputMuteLabel) outputMuteLabel.textContent = outputMuted ? "Loa phát: Tắt" : "Loa phát: Bật";
  if (outputMuteChip) outputMuteChip.textContent = outputMuted ? "Tắt" : "Bật";
  outputMuteButton.classList.toggle("muted", outputMuted);
  outputMuteButton.setAttribute("aria-pressed", String(outputMuted));
  outputMuteButton.title = outputMuted
    ? "Bật lại loa phát bản dịch"
    : "Tắt tiếng loa phát bản dịch";

  syncSettingsMirrors();

  if (pttMode) {
    if (micMuteDockBtn) micMuteDockBtn.hidden = true;
    if (stopSessionBtn) stopSessionBtn.hidden = !audioInitialized;
    if (livePillDock) livePillDock.classList.toggle("is-active", audioInitialized);
    return; // push-to-talk owns the Start button's label and colour
  }
  startAudioButton.classList.remove("ptt-mode", "ptt-active");
  if (!micRunning) {
    setStartOrbLabel("Bắt đầu dịch (liên tục)", { hideCaption: true });
    startAudioButton.classList.remove("muted", "is-live");
    startAudioButton.removeAttribute("aria-pressed");
    startAudioButton.removeAttribute("title");
    if (micMuteDockBtn) {
      micMuteDockBtn.hidden = true;
      micMuteDockBtn.classList.remove("is-muted");
    }
    if (stopSessionBtn) stopSessionBtn.hidden = true;
    if (livePillDock) {
      livePillDock.classList.remove("is-active", "is-muted");
      livePillDock.style.setProperty("--pill-amp", "0");
    }
    return;
  }
  setStartOrbLabel(
    micMuted ? "Mic đang tắt — nhấn để bật" : "Đang dịch — nhấn để tắt mic",
    { hideCaption: true }
  );
  startAudioButton.classList.toggle("muted", micMuted);
  startAudioButton.classList.toggle("is-live", true);
  startAudioButton.setAttribute("aria-pressed", String(micMuted));
  startAudioButton.title = micMuted
    ? "Bật lại micro"
    : "Tạm tắt micro";
  if (micMuteDockBtn) {
    micMuteDockBtn.hidden = false;
    micMuteDockBtn.classList.toggle("is-muted", micMuted);
    micMuteDockBtn.setAttribute("aria-pressed", String(micMuted));
    micMuteDockBtn.setAttribute("aria-label", micMuted ? "Bật lại micro" : "Tắt micro");
    micMuteDockBtn.title = micMuted ? "Bật lại micro" : "Tắt micro (vẫn giữ luồng chạy)";
  }
  if (stopSessionBtn) stopSessionBtn.hidden = false;
  if (livePillDock) {
    livePillDock.classList.add("is-active");
    livePillDock.classList.toggle("is-muted", micMuted);
    if (micMuted) livePillDock.style.setProperty("--pill-amp", "0");
  }
}

function stopAudioSession() {
  if (pttTailTimeout) { clearTimeout(pttTailTimeout); pttTailTimeout = null; }
  pttActivityOpen = false;
  micMonitor.detach();
  if (audioRecorderNode) {
    try {
      audioRecorderNode.port.postMessage({ command: "destroy" });
    } catch {
      // ignore
    }
  }
  if (micStream) {
    micStream.getTracks().forEach((t) => t.stop());
    micStream = null;
  }
  if (audioRecorderContext) {
    audioRecorderContext.close().catch(() => {});
    audioRecorderContext = null;
    audioRecorderNode = null;
  }
  flushPlaybackBuffer();
  finalizeTurn();
  activeMicStreamLabel = "";
  audioInitialized = false;
  startingAudio = false;
  micRunning = false;
  micMuted = false;
  is_audio = false;
  startAudioButton.classList.remove("is-starting", "is-live", "muted", "ptt-active");
  startAudioButton.disabled = wsConnectionStatus !== "connected";
  updateAudioControls();
  refreshSessionStatus();
}

if (micMuteDockBtn) {
  micMuteDockBtn.addEventListener("click", () => {
    if (!micRunning || pttMode) return;
    micMuted = !micMuted;
    is_audio = !micMuted;
    updateAudioControls();
    refreshSessionStatus();
  });
}

if (stopSessionBtn) {
  stopSessionBtn.addEventListener("click", () => {
    stopAudioSession();
  });
}

// Always-on mode: click Start, then the same button mutes/unmutes the mic.
startAudioButton.addEventListener("click", () => {
  if (pttMode) return;
  if (micRunning) {
    // Only stop sending frames — the mic stream stays open so unmuting is
    // instant and never re-prompts for permission.
    micMuted = !micMuted;
    is_audio = !micMuted;
    updateAudioControls();
    refreshSessionStatus();
    return;
  }
  startAudioButton.disabled = true;
  initAudioIfNeeded();
  is_audio = true;
});

// The translated speech, silenced without touching what is being sent up: the
// session keeps translating and the transcript keeps filling, this listener
// just stops hearing it.
outputMuteButton.addEventListener("click", () => {
  setOutputMuted(!outputMuted);
});

// PTT toggle
pttToggle.addEventListener("change", () => {
  pttMode = pttToggle.checked;
  if (pttTailTimeout) { clearTimeout(pttTailTimeout); pttTailTimeout = null; }
  pttActivityOpen = false;
  if (pttMode) {
    // PTT owns the button's label and colour, so drop the mic-mute role. The
    // speaker button is untouched — output mute is orthogonal to how the
    // microphone is gated, and stays available in both modes.
    micRunning = false;
    micMuted = false;
    is_audio = false;
    startAudioButton.classList.remove("muted", "is-live");
    startAudioButton.removeAttribute("aria-pressed");
    startAudioButton.removeAttribute("title");
    startAudioButton.classList.add("ptt-mode");
    startAudioButton.disabled = !audioInitialized;
    setStartOrbLabel("Giữ để nói (hoặc Space)");
    if (!audioInitialized) {
      initAudioIfNeeded();
    }
    updateAudioControls();
    if (!simulMode) {
      // Switch upstream session to manual VAD so mid-sentence pauses while
      // holding the button never trigger premature translation.
      reconnectWithNewLanguage({ preserveMessages: true });
    }
    refreshSessionStatus();
  } else {
    startAudioButton.classList.remove("ptt-mode");
    startAudioButton.classList.remove("ptt-active");
    micMonitor.detach();
    if (micStream) {
      micStream.getTracks().forEach((t) => t.stop());
      micStream = null;
    }
    if (audioRecorderContext) {
      audioRecorderContext.close().catch(() => {});
      audioRecorderContext = null;
      audioRecorderNode = null;
    }
    activeMicStreamLabel = "";
    is_audio = false;
    audioInitialized = false;
    micRunning = false;
    micMuted = false;
    updateAudioControls();
    reconnectWithNewLanguage({ preserveMessages: true });
    refreshSessionStatus();
  }
});

// PTT hold handlers
function pttDown(e) {
  if (!pttMode || startAudioButton.disabled) return;
  e.preventDefault();
  if (pttTailTimeout) { clearTimeout(pttTailTimeout); pttTailTimeout = null; }
  flushPlaybackBuffer();
  if (
    activeManualVad &&
    !pttActivityOpen &&
    websocket &&
    websocket.readyState === WebSocket.OPEN
  ) {
    websocket.send(JSON.stringify({ type: "activityStart" }));
    pttActivityOpen = true;
  }
  is_audio = true;
  startAudioButton.classList.add("ptt-active");
  setStartOrbLabel("Đang nói…");
  refreshSessionStatus();
}

let pttTailTimeout = null;

function pttUp() {
  if (!pttMode) return;
  startAudioButton.classList.remove("ptt-active");
  setStartOrbLabel("Giữ để nói (hoặc Space)");
  if (pttTailTimeout) clearTimeout(pttTailTimeout);
  // With manual VAD the server waits for explicit activityEnd; keep 550ms tail
  // so final words spoken right as the key is released are never clipped.
  const tailMs = activeManualVad ? 550 : 1500;
  pttTailTimeout = setTimeout(() => {
    is_audio = false;
    pttTailTimeout = null;
    if (
      activeManualVad &&
      pttActivityOpen &&
      websocket &&
      websocket.readyState === WebSocket.OPEN
    ) {
      websocket.send(JSON.stringify({ type: "activityEnd" }));
    }
    pttActivityOpen = false;
    refreshSessionStatus();
  }, tailMs);
}

startAudioButton.addEventListener("mousedown", pttDown);
startAudioButton.addEventListener("mouseup", pttUp);
startAudioButton.addEventListener("mouseleave", pttUp);
startAudioButton.addEventListener("touchstart", pttDown);
startAudioButton.addEventListener("touchend", pttUp);
startAudioButton.addEventListener("touchcancel", pttUp);

// Spacebar shortcut for PTT
document.addEventListener("keydown", (e) => {
  if (!pttMode || e.repeat) return;
  if (e.code === "Space" && !e.target.matches("input, textarea, select, button:not(#startAudioButton)")) {
    e.preventDefault();
    pttDown(e);
  }
});
document.addEventListener("keyup", (e) => {
  if (!pttMode) return;
  if (e.code === "Space" && !e.target.matches("input, textarea, select")) {
    e.preventDefault();
    pttUp();
  }
});

function audioRecorderHandler(pcmData) {
  if (!websocket || websocket.readyState !== WebSocket.OPEN || !is_audio) return;
  // Only gate mic frames during explicit manual replay (🔊 button), which uses a
  // separate AudioContext outside live AEC. Live translation streams continuously
  // (matching commit e4f1b40d) so fast follow-up sentences are never swallowed.
  if (performance.now() < replayGuardUntilMs) {
    websocket.send(new ArrayBuffer(pcmData.byteLength));
    return;
  }
  websocket.send(pcmData);
}

/**
 * Glossary (client-side, per browser)
 *
 * The glossary lives in this browser only — stored in localStorage and sent
 * to the server as the first WebSocket message of each session. The server
 * never persists it, so different browsers can run different glossaries
 * concurrently.
 */
const GLOSSARY_KEY = "live-translator.glossary.v2";
const MAX_GLOSSARY_BYTES = 256 * 1024;
const MAX_GLOSSARY_ENTRIES = 1000;

const glossaryOverlay = document.getElementById("glossaryOverlay");
const glossaryList = document.getElementById("glossaryList");
const glossaryCount = document.getElementById("glossaryCount");
const glossaryStatus = document.getElementById("glossaryStatus");
const glossaryFile = document.getElementById("glossaryFile");

let glossaryPairs = loadGlossaryFromStorage();
let glossaryDisplayMap = buildDisplayMap(glossaryPairs);

function normalizeEntry(p) {
  if (!p || typeof p.source !== "string" || typeof p.target !== "string") return null;
  const source = p.source;
  const target = p.target;
  const transcription = typeof p.transcription === "string" && p.transcription.length
    ? p.transcription
    : target;
  return { source, target, transcription };
}

function loadGlossaryFromStorage() {
  try {
    const raw = localStorage.getItem(GLOSSARY_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.map(normalizeEntry).filter(Boolean);
  } catch {
    return null;
  }
}

function saveGlossaryToStorage(pairs) {
  try {
    localStorage.setItem(GLOSSARY_KEY, JSON.stringify(pairs));
  } catch (err) {
    console.warn("Failed to persist glossary to localStorage:", err);
  }
}

function getGlossary() {
  return glossaryPairs || [];
}

function buildDisplayMap(pairs) {
  const map = [];
  for (const p of pairs || []) {
    if (p.transcription && p.transcription !== p.target) {
      map.push([p.target, p.transcription]);
    }
  }
  // Apply longer targets first so a longer match wins over a shorter prefix.
  map.sort((a, b) => b[0].length - a[0].length);
  return map;
}

function applyDisplayMap(text) {
  if (!text || !glossaryDisplayMap.length) return text;
  let out = text.normalize('NFKC');
  for (const [from, to] of glossaryDisplayMap) {
    const nFrom = from.normalize('NFKC');
    if (out.includes(nFrom)) out = out.split(nFrom).join(to);
  }
  return out;
}

function setGlossary(pairs) {
  glossaryPairs = pairs.map(normalizeEntry).filter(Boolean);
  glossaryDisplayMap = buildDisplayMap(glossaryPairs);
  saveGlossaryToStorage(glossaryPairs);
}

function parseGlossaryCsv(text) {
  const pairs = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    // Split into at most 3 fields so that the 2nd and 3rd may themselves
    // contain commas? The spec is simple CSV; we don't support quoted commas.
    const parts = line.split(",");
    if (parts.length < 2) {
      throw new Error(`Line ${i + 1} must be 'source,target' (3rd column optional).`);
    }
    const source = parts[0].trim();
    const target = parts[1].trim();
    const transcription = (parts.length >= 3 ? parts.slice(2).join(",").trim() : "") || target;
    if (!source || !target) {
      throw new Error(`Line ${i + 1} is missing source or target.`);
    }
    pairs.push({ source, target, transcription });
    if (pairs.length > MAX_GLOSSARY_ENTRIES) {
      throw new Error(`Too many entries (max ${MAX_GLOSSARY_ENTRIES}).`);
    }
  }
  return pairs;
}

const glossarySearch = document.getElementById("glossarySearch");
const glossaryAddForm = document.getElementById("glossaryAddForm");
const newTermSource = document.getElementById("newTermSource");
const newTermTarget = document.getElementById("newTermTarget");
const newTermDisplay = document.getElementById("newTermDisplay");
const toggleAddTermBtn = document.getElementById("toggleAddTermBtn");
const cancelAddTermBtn = document.getElementById("cancelAddTermBtn");
const exportGlossaryCsvBtn = document.getElementById("exportGlossaryCsv");
let editingGlossaryIndex = -1;

function renderGlossary(pairs, filterText = "") {
  const query = (filterText || (glossarySearch && glossarySearch.value) || "").trim().toLowerCase();
  glossaryCount.textContent = pairs.length;
  const indexed = pairs
    .map((entry, idx) => ({ entry, idx }))
    .filter(({ entry }) => {
      if (!query) return true;
      return (
        entry.source.toLowerCase().includes(query) ||
        entry.target.toLowerCase().includes(query) ||
        (entry.transcription || "").toLowerCase().includes(query)
      );
    });

  if (!indexed.length) {
    glossaryList.innerHTML = query
      ? '<div class="glossary-empty">Không tìm thấy thuật ngữ phù hợp.</div>'
      : '<div class="glossary-empty">Chưa có thuật ngữ nào. Nhấn "+ Thêm thuật ngữ" hoặc "Nhập CSV".</div>';
    return;
  }

  const table = document.createElement("table");
  table.className = "glossary-table";

  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const label of ["Thuật ngữ gốc (Source)", "Phiên âm / Dịch đọc", "Bản dịch hiển thị", ""]) {
    const th = document.createElement("th");
    th.textContent = label;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement("tbody");
  for (const { entry, idx } of indexed) {
    const tr = document.createElement("tr");
    for (const value of [entry.source, entry.target, entry.transcription || entry.target]) {
      const td = document.createElement("td");
      td.textContent = value;
      tr.appendChild(td);
    }

    const actionTd = document.createElement("td");
    actionTd.style.textAlign = "right";
    const actions = document.createElement("div");
    actions.className = "glossary-row-actions";

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "row-icon-btn";
    editBtn.title = "Sửa thuật ngữ";
    editBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>';
    editBtn.addEventListener("click", () => {
      editingGlossaryIndex = idx;
      if (newTermSource) newTermSource.value = entry.source;
      if (newTermTarget) newTermTarget.value = entry.target;
      if (newTermDisplay) newTermDisplay.value = entry.transcription !== entry.target ? entry.transcription : "";
      if (glossaryAddForm) glossaryAddForm.classList.remove("hidden");
      if (newTermSource) newTermSource.focus();
    });

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "row-icon-btn danger";
    delBtn.title = "Xóa thuật ngữ";
    delBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>';
    delBtn.addEventListener("click", () => {
      const next = getGlossary().filter((_, i) => i !== idx);
      setGlossary(next);
      renderGlossary(next);
      setGlossaryStatus("Đã xóa thuật ngữ. Áp dụng ở phiên tiếp theo.", "ok");
    });

    actions.appendChild(editBtn);
    actions.appendChild(delBtn);
    actionTd.appendChild(actions);
    tr.appendChild(actionTd);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);

  glossaryList.innerHTML = "";
  glossaryList.appendChild(table);
}

if (glossarySearch) {
  glossarySearch.addEventListener("input", () => renderGlossary(getGlossary(), glossarySearch.value));
}

if (toggleAddTermBtn && glossaryAddForm) {
  toggleAddTermBtn.addEventListener("click", () => {
    editingGlossaryIndex = -1;
    glossaryAddForm.reset();
    glossaryAddForm.classList.toggle("hidden");
    if (!glossaryAddForm.classList.contains("hidden") && newTermSource) {
      newTermSource.focus();
    }
  });
}

if (cancelAddTermBtn && glossaryAddForm) {
  cancelAddTermBtn.addEventListener("click", () => {
    editingGlossaryIndex = -1;
    glossaryAddForm.reset();
    glossaryAddForm.classList.add("hidden");
  });
}

if (glossaryAddForm) {
  glossaryAddForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const src = (newTermSource && newTermSource.value.trim()) || "";
    const tgt = (newTermTarget && newTermTarget.value.trim()) || "";
    const disp = (newTermDisplay && newTermDisplay.value.trim()) || tgt;
    if (!src || !tgt) return;
    const list = [...getGlossary()];
    if (editingGlossaryIndex >= 0 && editingGlossaryIndex < list.length) {
      list[editingGlossaryIndex] = { source: src, target: tgt, transcription: disp };
      setGlossaryStatus("Đã cập nhật thuật ngữ. Áp dụng ở phiên tiếp theo.", "ok");
    } else {
      list.unshift({ source: src, target: tgt, transcription: disp });
      setGlossaryStatus("Đã thêm thuật ngữ. Áp dụng ở phiên tiếp theo.", "ok");
    }
    editingGlossaryIndex = -1;
    setGlossary(list);
    renderGlossary(list);
    glossaryAddForm.reset();
    glossaryAddForm.classList.add("hidden");
  });
}

if (exportGlossaryCsvBtn) {
  exportGlossaryCsvBtn.addEventListener("click", () => {
    const rows = getGlossary().map((p) =>
      p.transcription && p.transcription !== p.target
        ? `${p.source},${p.target},${p.transcription}`
        : `${p.source},${p.target}`
    );
    const blob = new Blob(["\uFEFF" + rows.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "live-translator-glossary.csv";
    a.click();
    URL.revokeObjectURL(url);
    setGlossaryStatus(`Đã xuất ${rows.length} thuật ngữ ra CSV.`, "ok");
  });
}

function setGlossaryStatus(text, kind) {
  glossaryStatus.textContent = text || "";
  glossaryStatus.className = "glossary-status" + (kind ? " " + kind : "");
}

async function fetchDefaultGlossary() {
  const resp = await fetch("/api/glossary/defaults");
  if (!resp.ok) throw new Error("HTTP " + resp.status);
  const { pairs } = await resp.json();
  return pairs;
}

async function ensureGlossarySeeded() {
  if (glossaryPairs !== null) return;
  try {
    const defaults = await fetchDefaultGlossary();
    setGlossary(defaults);
  } catch (err) {
    console.warn("Failed to seed default glossary:", err);
    setGlossary([]);
  }
}

ensureGlossarySeeded();

document.getElementById("openGlossary").addEventListener("click", async () => {
  glossaryOverlay.classList.remove("hidden");
  setGlossaryStatus("");
  await ensureGlossarySeeded();
  renderGlossary(getGlossary());
});

document.getElementById("closeGlossary").addEventListener("click", () => {
  glossaryOverlay.classList.add("hidden");
});

glossaryOverlay.addEventListener("click", (e) => {
  if (e.target === glossaryOverlay) glossaryOverlay.classList.add("hidden");
});

async function importGlossaryFile(file) {
  if (!file) return;
  if (!file.name.toLowerCase().endsWith(".csv")) {
    setGlossaryStatus("Tệp phải có đuôi .csv.", "error");
    return;
  }
  if (file.size > MAX_GLOSSARY_BYTES) {
    setGlossaryStatus(`Tệp vượt quá ${MAX_GLOSSARY_BYTES} bytes.`, "error");
    return;
  }
  try {
    const text = await file.text();
    const pairs = parseGlossaryCsv(text);
    setGlossary(pairs);
    renderGlossary(pairs);
    setGlossaryStatus(
      `Đã nhập ${pairs.length} thuật ngữ. Áp dụng ở phiên tiếp theo.`,
      "ok"
    );
    glossaryFile.value = "";
  } catch (err) {
    setGlossaryStatus("Lỗi nhập CSV: " + err.message, "error");
  }
}

if (glossaryFile) {
  glossaryFile.addEventListener("change", () => importGlossaryFile(glossaryFile.files[0]));
}

const uploadGlossaryBtn = document.getElementById("uploadGlossary");
if (uploadGlossaryBtn) {
  uploadGlossaryBtn.addEventListener("click", () => importGlossaryFile(glossaryFile.files[0]));
}

document.getElementById("resetGlossary").addEventListener("click", async () => {
  try {
    const defaults = await fetchDefaultGlossary();
    setGlossary(defaults);
    renderGlossary(defaults);
    setGlossaryStatus(
      `Reset to ${defaults.length} default entries. Applies on next session.`,
      "ok"
    );
    glossaryFile.value = "";
  } catch (err) {
    setGlossaryStatus("Reset failed: " + err.message, "error");
  }
});

/**
 * Audio device preferences (per browser, stored in localStorage)
 *
 * Each kind keeps a *ranked* list of devices the user has picked, most recent
 * first. Whichever entry is highest-ranked among the devices currently attached
 * wins — so plugging a favourite headset back in reclaims it automatically,
 * and unplugging it drops to the next choice rather than to the system default.
 *
 * An entry records both the deviceId and the label. The id is the precise
 * handle but a perishable one: the browser re-salts it whenever site
 * permissions are cleared, and some devices return with a new id after a
 * replug. The label survives that, so it is the fallback — and whenever a
 * label rescues a lookup, the fresh id is written back over the stale one.
 */
const AUDIO_INPUT_KEY = "live-translator.audio.inputPriority";
const AUDIO_OUTPUT_KEY = "live-translator.audio.outputPriority";
const MAX_PRIORITY_ENTRIES = 10;

// Superseded single-device keys, still read once to migrate existing browsers.
const LEGACY_KEYS = {
  [AUDIO_INPUT_KEY]: ["live-translator.audio.inputDeviceId", "live-translator.audio.inputLabel"],
  [AUDIO_OUTPUT_KEY]: ["live-translator.audio.outputDeviceId", "live-translator.audio.outputLabel"],
};

/** The ranked list for one device kind, best first. Entries are {id, label}. */
function getPriority(key) {
  try {
    const list = JSON.parse(localStorage.getItem(key) || "null");
    if (Array.isArray(list)) {
      return list.filter((e) => e && typeof e === "object" && (e.id || e.label));
    }
  } catch {
    // Corrupt JSON is not worth surfacing — fall through and re-derive.
  }
  const [idKey, labelKey] = LEGACY_KEYS[key];
  const id = localStorage.getItem(idKey) || "";
  const label = localStorage.getItem(labelKey) || "";
  return id || label ? [{ id, label }] : [];
}

function setPriority(key, list) {
  if (list.length) {
    localStorage.setItem(key, JSON.stringify(list.slice(0, MAX_PRIORITY_ENTRIES)));
  } else {
    localStorage.removeItem(key);
  }
  for (const k of LEGACY_KEYS[key]) localStorage.removeItem(k);
}

// Upgrade the old single-device keys once, at load, so there is exactly one
// representation on disk from here on.
for (const key of [AUDIO_INPUT_KEY, AUDIO_OUTPUT_KEY]) {
  if (!localStorage.getItem(key) && LEGACY_KEYS[key].some((k) => localStorage.getItem(k))) {
    setPriority(key, getPriority(key));
  }
}

/** Same physical device? Ids are authoritative; labels cover a re-salted id. */
function sameDevice(a, b) {
  if (a.id && b.id && a.id === b.id) return true;
  return !!(a.label && a.label === b.label);
}

/** Move a device to the top of its ranked list. */
function promoteDevice(key, entry) {
  setPriority(key, [entry, ...getPriority(key).filter((e) => !sameDevice(e, entry))]);
}

/**
 * The best currently-attached device for a kind, or null for "system default".
 *
 * Only usable once labels are visible; before microphone permission is granted
 * `enumerateDevices()` returns blank labels and ids, so callers must be ready
 * for a null here to mean "don't know yet" rather than "nothing matches".
 */
function pickPreferred(key, devices) {
  const list = getPriority(key);
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    const byId = entry.id && devices.find((d) => d.deviceId === entry.id);
    const match = byId || (entry.label && devices.find((d) => d.label === entry.label));
    if (!match) continue;
    if (!byId) {
      // The label rescued a stale id — write the current one back in place,
      // keeping the entry's rank.
      list[i] = { id: match.deviceId, label: match.label || entry.label };
      setPriority(key, list);
    }
    return match;
  }
  return null;
}

/** Repair the top-ranked entry's id from the stream we actually got. */
function healInputPriority(stream) {
  const track = stream && stream.getAudioTracks()[0];
  const list = getPriority(AUDIO_INPUT_KEY);
  if (!track || !list.length) return; // never pin an implicit default
  const id = track.getSettings().deviceId;
  if (!id) return;
  const entry = { id, label: track.label || list[0].label || "" };
  // Only rewrite the entry this stream corresponds to; a fallback to some
  // lower-ranked device must not promote it over the user's real first choice.
  const idx = list.findIndex((e) => sameDevice(e, entry));
  if (idx === -1) return;
  list[idx] = entry;
  setPriority(AUDIO_INPUT_KEY, list);
}

const audioOverlay = document.getElementById("audioOverlay");
const audioInputSelect = document.getElementById("audioInputSelect");
const audioOutputSelect = document.getElementById("audioOutputSelect");
const audioHint = document.getElementById("audioHint");

async function populateAudioDevices() {
  let devices;
  try {
    devices = await navigator.mediaDevices.enumerateDevices();
    if (!devices.some(d => d.label)) {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach(t => t.stop());
      devices = await navigator.mediaDevices.enumerateDevices();
    }
  } catch {
    audioHint.textContent = "Could not enumerate audio devices.";
    return;
  }

  const inputs = devices.filter(d => d.kind === "audioinput");
  const outputs = devices.filter(d => d.kind === "audiooutput");
  const hasLabels = inputs.some(d => d.label);

  audioHint.textContent = hasLabels
    ? ""
    : "Grant microphone permission to see device names.";

  fillDeviceSelect(audioInputSelect, inputs, "Microphone", AUDIO_INPUT_KEY);
  fillDeviceSelect(audioOutputSelect, outputs, "Speaker", AUDIO_OUTPUT_KEY);
}

/** Rebuild a device dropdown, selecting the best-ranked attached device. */
function fillDeviceSelect(select, devices, noun, key) {
  select.innerHTML = "";
  const dflt = document.createElement("option");
  dflt.value = "";
  dflt.textContent = "Mặc định hệ thống";
  select.appendChild(dflt);

  const preferred = pickPreferred(key, devices);
  for (const d of devices) {
    const opt = document.createElement("option");
    opt.value = d.deviceId;
    opt.textContent = d.label || `${noun} (${d.deviceId.slice(0, 8)}...)`;
    // The visible text falls back to a truncated id when labels are hidden;
    // keep the real label separate so we never persist that placeholder.
    opt.dataset.label = d.label || "";
    if (d === preferred) opt.selected = true;
    select.appendChild(opt);
  }
}

/** The label of the option currently chosen in a device dropdown. */
function selectedLabel(select) {
  const opt = select.selectedOptions[0];
  return opt ? opt.dataset.label || "" : "";
}

/**
 * Record an explicit pick. Choosing a real device ranks it first; choosing
 * "System Default" is a deliberate opt-out, so it clears the list rather than
 * being outranked by an earlier favourite the moment one gets plugged in.
 */
function onDevicePicked(key, select) {
  if (select.value) promoteDevice(key, { id: select.value, label: selectedLabel(select) });
  else setPriority(key, []);
}

/**
 * Record a pick and act on it straight away.
 *
 * Persisting alone was not enough: the running pipeline kept reading the old
 * device until the app was reloaded, so the dropdown looked like it had done
 * something it had not. `restartRecorder`/`restartPlayer` no-op while audio is
 * stopped, in which case the next Start reads the same ranking anyway.
 *
 * The in-flight latch is shared with the devicechange handler so a plug event
 * and a manual pick cannot rebuild the same pipeline at the same time.
 */
async function applyDevicePick(key, select, restart, noun) {
  onDevicePicked(key, select);
  if (deviceSwitchInFlight) return;
  deviceSwitchInFlight = true;
  try {
    await restart();
  } catch (err) {
    console.error(`Failed to switch ${noun}:`, err);
  } finally {
    deviceSwitchInFlight = false;
  }
}

audioInputSelect.addEventListener("change", async () => {
  await applyDevicePick(AUDIO_INPUT_KEY, audioInputSelect, restartRecorder, "microphone");
  if (!audioRecorderContext) {
    await startModalMicPreview();
  }
  updateActiveMicDisplay();
  updateSpeakerNote();
});

audioOutputSelect.addEventListener("change", async () => {
  await applyDevicePick(AUDIO_OUTPUT_KEY, audioOutputSelect, restartPlayer, "speaker");
  updateSpeakerNote();
});

/** deviceId the granted stream is really reading from ("" if unknown). */
function inputDeviceIdOf(stream) {
  const track = stream && stream.getAudioTracks()[0];
  return (track && track.getSettings().deviceId) || "";
}

/** Rebuild the mic pipeline against the current preference ranking. */
async function restartRecorder() {
  if (!audioRecorderContext) return;
  micMonitor.detach();
  if (audioRecorderNode) {
    try {
      audioRecorderNode.port.postMessage({ command: "destroy" });
    } catch {
      // ignore
    }
  }
  if (micStream) micStream.getTracks().forEach(t => t.stop());
  await audioRecorderContext.close();
  const [node, ctx, stream] = await startAudioRecorderWorklet(
    audioRecorderHandler,
    getPriority(AUDIO_INPUT_KEY),
    { aiNoiseSuppression: getAiNoiseSuppression() }
  );
  audioRecorderNode = node;
  audioRecorderContext = ctx;
  micStream = stream;
  activeInputDeviceId = inputDeviceIdOf(stream);
  healInputPriority(stream);
  ctx.addEventListener("statechange", refreshSessionStatus);
  attachActiveMicMonitor();
}

/** Rebuild the playback pipeline against the current preference ranking. */
async function restartPlayer() {
  if (!audioPlayerContext) return;
  await audioPlayerContext.close();
  const [node, ctx, sinkId, gain] = await startAudioPlayerWorklet(getPriority(AUDIO_OUTPUT_KEY));
  audioPlayerNode = node;
  audioPlayerContext = ctx;
  activeOutputDeviceId = sinkId;
  audioPlayerGain = gain;
  ctx.addEventListener("statechange", refreshSessionStatus);
  // Switching speakers must not un-mute the output.
  applyOutputGain();
}

function applyLiveSessionSettingsIfChanged() {
  updateGlossarySimulNote();
  const desiredModel = getActiveModeModel();
  const desiredPause = getPausePreset();
  const modelChanged = Boolean(desiredModel && desiredModel !== activeSessionModel);
  const pauseChanged = Boolean(!simulMode && desiredPause && desiredPause !== activePausePreset);
  if (voiceSettingsChanged() || modelChanged || pauseChanged) {
    reconnectWithNewLanguage({ preserveMessages: true });
  }
}

function closeAudioModal() {
  stopVoicePreview();
  audioOverlay.classList.add("hidden");
  // Stop preview-only capture so the mic indicator light goes off when idle.
  if (!micStream) {
    micMonitor.detach();
    previewMicError = "";
  }
  updateActiveMicDisplay();
  applyLiveSessionSettingsIfChanged();
}

const applyAudioBtn = document.getElementById("applyAudio");
if (applyAudioBtn) {
  applyAudioBtn.addEventListener("click", () => {
    closeAudioModal();
  });
}

// Instant auto-apply when changing voice, style, pause preset, or AI models
for (const sel of [
  voiceModeSelect,
  voiceSelect,
  translationStyleSelect,
  pausePresetSelect,
  convoModelSelect,
  simulModelSelect,
]) {
  if (sel) {
    sel.addEventListener("change", () => {
      applyLiveSessionSettingsIfChanged();
    });
  }
}

document.getElementById("closeAudio").addEventListener("click", closeAudioModal);
const cancelAudioBtn = document.getElementById("cancelAudio");
if (cancelAudioBtn) cancelAudioBtn.addEventListener("click", closeAudioModal);

function switchSettingsTab(tab) {
  document.querySelectorAll("[data-settings-tab]").forEach((b) =>
    b.classList.toggle("active", b.dataset.settingsTab === tab)
  );
  document.querySelectorAll("[data-settings-pane]").forEach((p) =>
    p.classList.toggle("active", p.dataset.settingsPane === tab)
  );
  const contentEl = audioOverlay && audioOverlay.querySelector(".settings-content");
  if (contentEl) contentEl.scrollTop = 0;
  const footerEl = audioOverlay && audioOverlay.querySelector(".cg-settings-footer");
  if (footerEl) footerEl.hidden = tab === "knowledge";
  if (tab === "connect" && guestConnect) {
    guestConnect.ensureReady();
  }
  if (tab === "knowledge" && knowledgeAdmin) {
    knowledgeAdmin.load();
  }
}

// Settings sidebar tabs (Audio / General / Appearance / Connect / Models)
document.querySelectorAll("[data-settings-tab]").forEach((btn) => {
  btn.addEventListener("click", () => switchSettingsTab(btn.dataset.settingsTab));
});

if (modeCardContinuous) {
  modeCardContinuous.addEventListener("click", () => {
    if (pttMode && !pttToggle.disabled) {
      pttToggle.checked = false;
      pttToggle.dispatchEvent(new Event("change"));
    }
    syncSettingsMirrors();
  });
}

if (modeCardPtt) {
  modeCardPtt.addEventListener("click", () => {
    if (!pttMode && !pttToggle.disabled) {
      pttToggle.checked = true;
      pttToggle.dispatchEvent(new Event("change"));
    }
    syncSettingsMirrors();
  });
}

if (settingsSimulMirror) {
  settingsSimulMirror.addEventListener("change", () => {
    simulToggle.checked = settingsSimulMirror.checked;
    simulToggle.dispatchEvent(new Event("change"));
  });
}

if (settingsAutoSpeakMirror) {
  settingsAutoSpeakMirror.addEventListener("change", () => {
    setOutputMuted(!settingsAutoSpeakMirror.checked);
  });
}

audioOverlay.addEventListener("click", (e) => {
  if (e.target === audioOverlay) closeAudioModal();
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!audioOverlay.classList.contains("hidden")) closeAudioModal();
  if (!glossaryOverlay.classList.contains("hidden")) glossaryOverlay.classList.add("hidden");
});

/**
 * Re-pick devices whenever the attached set changes.
 *
 * Plugging in a device the user ranks above the one in use switches to it, and
 * losing the device in use drops to the next-best rather than to the system
 * default. Nothing happens while audio is stopped — the next Start reads the
 * same ranking anyway.
 *
 * Browsers fire `devicechange` several times for a single physical event (and
 * once more after switching, since claiming a device perturbs the list), so
 * the handler is debounced and re-entrancy is latched out.
 */
const DEVICE_CHANGE_DEBOUNCE_MS = 500;
let deviceChangeTimer = null;
let deviceSwitchInFlight = false;

async function onDeviceChange() {
  if (!audioOverlay.classList.contains("hidden")) {
    await populateAudioDevices();
    updateSpeakerNote();
    if (!micStream) await startModalMicPreview();
  }
  if (deviceSwitchInFlight || (!audioRecorderContext && !audioPlayerContext)) return;

  let devices;
  try {
    devices = await navigator.mediaDevices.enumerateDevices();
  } catch {
    return;
  }
  const preferredIn = pickPreferred(AUDIO_INPUT_KEY, devices.filter(d => d.kind === "audioinput"));
  const preferredOut = pickPreferred(AUDIO_OUTPUT_KEY, devices.filter(d => d.kind === "audiooutput"));
  // A null pick means no ranked device is attached; the pipeline is already on
  // the system default in that case, so there is nothing to move to.
  const swapIn = preferredIn && preferredIn.deviceId !== activeInputDeviceId;
  const swapOut = preferredOut && preferredOut.deviceId !== activeOutputDeviceId;
  if (!swapIn && !swapOut) return;

  deviceSwitchInFlight = true;
  try {
    if (swapIn) {
      await restartRecorder();
      console.info(`Switched microphone to ${preferredIn.label || "preferred device"}`);
    }
    if (swapOut) {
      await restartPlayer();
      console.info(`Switched speaker to ${preferredOut.label || "preferred device"}`);
    }
  } catch (err) {
    console.error("Failed to switch audio device:", err);
  } finally {
    deviceSwitchInFlight = false;
  }
}

if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
  navigator.mediaDevices.addEventListener("devicechange", () => {
    clearTimeout(deviceChangeTimer);
    deviceChangeTimer = setTimeout(onDeviceChange, DEVICE_CHANGE_DEBOUNCE_MS);
  });
}

/**
 * Translation voice (per browser)
 *
 * The prebuilt voice the Live API speaks the translation in. The list and the
 * default come from /api/languages so the server stays the single source of
 * truth; the server also re-validates, since an unknown voice name makes the
 * upstream connect fail outright.
 *
 * The voice is fixed for the lifetime of a Live session, so changing it takes
 * effect on the next connection.
 */
function getVoiceSettings() {
  const simulModel = getSimulModel() || window._simulModelName || "gemini-4-live-translate";
  return {
    voice: voiceSelect.value || localStorage.getItem(VOICE_KEY) || "",
    matchSpeaker: simulMode && simulSpeakerMatchModels.has(simulModel)
      && localStorage.getItem(VOICE_MODE_KEY) === "match",
    translationStyle: (!simulMode || simulGlossaryModels.has(simulModel))
      && localStorage.getItem(TRANSLATION_STYLE_KEY) === "professional" ? "professional" : "neutral",
  };
}

function voiceSettingsChanged() {
  if (!activeVoiceSettings) return false;
  const desired = getVoiceSettings();
  return desired.translationStyle !== activeVoiceSettings.translationStyle
    || desired.matchSpeaker !== activeVoiceSettings.matchSpeaker
    || (!desired.matchSpeaker && desired.voice !== activeVoiceSettings.voice);
}

function syncVoiceSettings() {
  const simulModel = getSimulModel() || window._simulModelName || "gemini-4-live-translate";
  const supportsMatch = simulMode && simulSpeakerMatchModels.has(simulModel);
  const supportsStyle = !simulMode || simulGlossaryModels.has(simulModel);
  const { matchSpeaker, translationStyle } = getVoiceSettings();

  voiceModeSelect.disabled = !supportsMatch;
  voiceModeSelect.value = matchSpeaker ? "match" : "preset";
  document.getElementById("voiceModeHint").textContent = supportsMatch
    ? "Tự điều chỉnh cao độ, nhịp điệu và sắc thái theo giọng người đang nói."
    : "Tính năng nhại giọng khả dụng ở chế độ Dịch đuổi (Simul · Thông minh).";
  document.getElementById("presetVoiceSetting").hidden = matchSpeaker;
  voiceSelect.disabled = matchSpeaker;
  translationStyleSelect.disabled = !supportsStyle;
  translationStyleSelect.value = translationStyle;
  document.getElementById("translationStyleHint").hidden = supportsStyle;
}

function populateVoiceSelect(voices, defaultVoice) {
  if (!voices) return;
  const saved = localStorage.getItem(VOICE_KEY);
  const chosen = saved && saved in voices ? saved : defaultVoice;
  voiceSelect.innerHTML = "";
  for (const [name, tone] of Object.entries(voices)) {
    const opt = document.createElement("option");
    opt.value = name;
    opt.textContent = `${name} — ${tone}`;
    if (name === chosen) opt.selected = true;
    voiceSelect.appendChild(opt);
  }
}

voiceSelect.addEventListener("change", () => {
  localStorage.setItem(VOICE_KEY, voiceSelect.value);
});

voiceModeSelect.addEventListener("change", () => {
  localStorage.setItem(VOICE_MODE_KEY, voiceModeSelect.value);
  syncVoiceSettings();
});

translationStyleSelect.addEventListener("change", () => {
  localStorage.setItem(TRANSLATION_STYLE_KEY, translationStyleSelect.value);
});

function getConvoModel() {
  return (convoModelSelect && convoModelSelect.value) || localStorage.getItem(CONVO_MODEL_KEY) || "";
}

function getSimulModel() {
  return (simulModelSelect && simulModelSelect.value) || localStorage.getItem(SIMUL_MODEL_KEY) || "";
}

function getActiveModeModel() {
  return simulMode ? getSimulModel() : getConvoModel();
}

function populateModelSelect(select, models, defaultModel, storageKey) {
  if (!select || !models) return;
  const saved = localStorage.getItem(storageKey);
  const chosen = saved && saved in models ? saved : defaultModel;
  select.innerHTML = "";
  for (const [id, desc] of Object.entries(models)) {
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = desc || id;
    if (id === chosen) opt.selected = true;
    select.appendChild(opt);
  }
}

if (convoModelSelect) {
  convoModelSelect.addEventListener("change", () => {
    localStorage.setItem(CONVO_MODEL_KEY, convoModelSelect.value);
  });
}

if (simulModelSelect) {
  simulModelSelect.addEventListener("change", () => {
    localStorage.setItem(SIMUL_MODEL_KEY, simulModelSelect.value);
    updateGlossarySimulNote();
    syncVoiceSettings();
  });
}

function getPausePreset() {
  return (pausePresetSelect && pausePresetSelect.value) || localStorage.getItem(PAUSE_PRESET_KEY) || "";
}

function populatePauseSelect(presets, defaultPreset) {
  if (!pausePresetSelect || !presets) return;
  const saved = localStorage.getItem(PAUSE_PRESET_KEY);
  const chosen = saved && saved in presets ? saved : defaultPreset;
  pausePresetSelect.innerHTML = "";
  for (const [id, label] of Object.entries(presets)) {
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = label;
    if (id === chosen) opt.selected = true;
    pausePresetSelect.appendChild(opt);
  }
}

if (pausePresetSelect) {
  pausePresetSelect.addEventListener("change", () => {
    localStorage.setItem(PAUSE_PRESET_KEY, pausePresetSelect.value);
  });
}

function updateModelBadges() {
  if (convoModelBadge) convoModelBadge.classList.toggle("hidden", simulMode);
  if (simulModelBadge) simulModelBadge.classList.toggle("hidden", !simulMode);
}

function updateModelDisplay() {
  updateModelBadges();
}

document.getElementById("openOverlay").addEventListener("click", () => {
  window.open("/caption", "live-translator-caption");
});

/**
 * Microphone & speaker diagnostics + clear session status strip
 */
let speakerFeedbackTimer = null;
let lastModalMicHint = "";

function cleanDeviceLabel(raw) {
  if (!raw) return "";
  // Windows prefixes virtual endpoints with "Default - " or "Communications - ";
  // stripping the prefix keeps the real hardware name readable in the pill.
  return raw.replace(/^(Default|Communications)\s*-\s*/i, "").trim() || raw;
}

function updateActiveMicDisplay() {
  if (!activeMicNameEl || !micStatusPill) return;
  let fullLabel = "";
  if (micStream) {
    const track = micStream.getAudioTracks()[0];
    fullLabel = (track && track.label) || activeMicStreamLabel || "";
  }
  if (!fullLabel) {
    const prefs = getPriority(AUDIO_INPUT_KEY);
    fullLabel = (prefs[0] && prefs[0].label) || "";
  }
  const shortName = cleanDeviceLabel(fullLabel) || "System Default";
  activeMicNameEl.textContent = shortName;

  const transmitting = audioInitialized && is_audio && !hardwareMicMuted;
  micStatusPill.classList.toggle("is-muted", !transmitting);
  micStatusPill.title = fullLabel
    ? `Microphone: ${fullLabel} — click to test or switch`
    : "Microphone: System Default — click to test or switch";
}

function setModalMicHint(text, kind = "") {
  if (!modalMicStatus) return;
  const key = `${kind}:${text}`;
  if (key === lastModalMicHint) return;
  lastModalMicHint = key;
  modalMicStatus.textContent = text;
  modalMicStatus.className = "audio-subnote" + (kind ? ` ${kind}` : "");
}

const emptyLiveWaveEl = document.querySelector(".empty-live-wave");
let lastMicAmpSent = -1;

const micMonitor = new MicLevelMonitor(({ level, hardwareMuted, label }) => {
  const hwChanged = hardwareMuted !== hardwareMicMuted;
  const labelChanged = label && label !== activeMicStreamLabel && !!micStream;
  hardwareMicMuted = hardwareMuted;
  if (micStream && label) activeMicStreamLabel = label;

  const transmitting = audioInitialized && is_audio && !hardwareMuted;
  const mainLevel = transmitting ? level : 0;
  if (Math.abs(mainLevel - lastMicAmpSent) >= 0.015) {
    lastMicAmpSent = mainLevel;
    const ampStr = mainLevel.toFixed(3);
    if (mainMicMeterFill) {
      mainMicMeterFill.style.transform = `scaleX(${ampStr})`;
    }
    // Scope --mic-amp ONLY to the local wave element (never documentElement),
    // avoiding 60fps full-document style recalculation & GPU repaint freezes.
    if (emptyLiveWaveEl && (!messagesDiv || messagesDiv.childElementCount === 0)) {
      emptyLiveWaveEl.style.setProperty("--mic-amp", ampStr);
    }
    if (livePillDock && (micRunning || pttActivityOpen) && !micMuted) {
      // Balanced voice-reactive curve: filters room noise (<0.035) and scales smoothly with speech.
      const boosted = level < 0.035 ? 0 : Math.min(1, Math.pow((level - 0.03) * 1.65, 0.85));
      livePillDock.style.setProperty("--pill-amp", boosted.toFixed(3));
    }
  }

  if (modalMicMeterFill && !audioOverlay.classList.contains("hidden")) {
    modalMicMeterFill.style.transform = `scaleX(${level.toFixed(3)})`;
    if (modalMicMeter) {
      modalMicMeter.setAttribute("aria-valuenow", String(Math.round(level * 100)));
    }
    if (previewMicError) {
      setModalMicHint(previewMicError, "error");
    } else if (hardwareMuted) {
      setModalMicHint("Micro đang bị tắt tiếng bởi Windows hoặc nút cứng trên tai nghe", "warn");
    } else if (level > 0.1) {
      setModalMicHint(
        micRunning && micMuted
          ? "Đã nhận tín hiệu (hiện đang tắt mic ở thanh chính)"
          : "Tín hiệu micro tốt",
        "ok"
      );
    } else {
      setModalMicHint(
        micRunning && micMuted
          ? "Nói để kiểm tra (hiện đang tắt mic ở thanh chính)"
          : "Nói vào micro để kiểm tra mức âm",
        ""
      );
    }
  }

  if (hwChanged || labelChanged) {
    updateActiveMicDisplay();
    refreshSessionStatus();
  }
});

function attachActiveMicMonitor() {
  if (!micStream) return;
  previewMicError = "";
  const track = micStream.getAudioTracks()[0];
  activeMicStreamLabel = (track && track.label) || "";
  micMonitor.attach(micStream, audioRecorderContext, { ownsStream: false });
  updateActiveMicDisplay();
  refreshSessionStatus();
}

async function startModalMicPreview() {
  if (micStream) {
    attachActiveMicMonitor();
    return;
  }
  previewMicError = "";
  setModalMicHint("Đang mở kiểm tra micro…", "");
  try {
    const previewStream = await getMicStream(getPriority(AUDIO_INPUT_KEY));
    if (audioOverlay.classList.contains("hidden") || micStream) {
      previewStream.getTracks().forEach((t) => t.stop());
      return;
    }
    micMonitor.attach(previewStream, null, { ownsStream: true });
    updateSpeakerNote();
  } catch (err) {
    previewMicError =
      err && err.name === "NotAllowedError"
        ? "Chưa cấp quyền micro — hãy cho phép truy cập trong cài đặt trình duyệt"
        : "Không thể truy cập micro đã chọn";
    setModalMicHint(previewMicError, "error");
  }
}

function updateSpeakerNote(transientText = "", kind = "") {
  if (!speakerStatusNote) return;
  if (transientText) {
    speakerStatusNote.textContent = transientText;
    speakerStatusNote.className = "audio-subnote" + (kind ? ` ${kind}` : "");
    return;
  }
  if (outputMuted) {
    speakerStatusNote.textContent =
      "Âm thanh dịch hiện đang tắt loa ở menu tiện ích.";
    speakerStatusNote.className = "audio-subnote";
  } else {
    speakerStatusNote.textContent = "";
    speakerStatusNote.className = "audio-subnote";
  }
}

if (testSpeakerBtn) {
  testSpeakerBtn.addEventListener("click", async () => {
    if (testSpeakerBtn.disabled) return;
    if (speakerFeedbackTimer) {
      clearTimeout(speakerFeedbackTimer);
      speakerFeedbackTimer = null;
    }
    testSpeakerBtn.disabled = true;
    testSpeakerBtn.classList.add("is-playing");
    testSpeakerBtn.textContent = "Đang phát…";
    updateSpeakerNote("Đang phát âm báo kiểm tra…", "ok");
    try {
      const selectedOutId = audioOutputSelect ? audioOutputSelect.value : "";
      const targetPrefs = selectedOutId
        ? [{ id: selectedOutId, label: selectedLabel(audioOutputSelect) }]
        : [];
      // Always use a dedicated short-lived AudioContext so setSinkId targets the
      // exact speaker currently selected in the dropdown (even mid-session).
      await playSpeakerTestChime(targetPrefs, null);
      updateSpeakerNote(
        outputMuted
          ? "Đã phát âm báo kiểm tra (lưu ý: loa dịch đang tắt ở menu tiện ích)"
          : "Đã phát âm báo kiểm tra",
        "ok"
      );
    } catch (err) {
      console.error("Speaker test failed:", err);
      updateSpeakerNote("Không thể phát âm báo trên loa này", "error");
    } finally {
      testSpeakerBtn.disabled = false;
      testSpeakerBtn.classList.remove("is-playing");
      testSpeakerBtn.textContent = "Phát thử";
      speakerFeedbackTimer = setTimeout(() => {
        speakerFeedbackTimer = null;
        updateSpeakerNote();
      }, 3500);
    }
  });
}

function refreshSessionStatus() {
  if (!sessionStateBadge || !sessionStateText) return;
  const { src, tgt } = getLanguageNames();
  const contextSuspended =
    (audioRecorderContext && audioRecorderContext.state === "suspended") ||
    (audioPlayerContext && audioPlayerContext.state === "suspended");

  const info = describeSessionState({
    wsStatus: wsConnectionStatus,
    audioError: lastAudioError,
    startingAudio,
    audioInitialized,
    contextSuspended,
    hardwareMicMuted: audioInitialized && hardwareMicMuted,
    pttMode,
    isTransmitting: is_audio,
    micRunning,
    micMuted,
    outputMuted,
    isPlayingOutput: performance.now() < playoutEndMs,
    simulMode,
    simulSkippedTarget,
    sourceName: src,
    targetName: tgt,
  });

  const hideSessionBadge =
    info.text === "Mic off — not listening" ||
    info.text === "Ready — click Start to begin" ||
    info.text.startsWith("Listening —") ||
    info.text.startsWith("Playing translation") ||
    info.text.startsWith("Starting microphone") ||
    info.text.startsWith("Disconnected") ||
    info.text.startsWith("Audio error");
  sessionStateBadge.hidden = hideSessionBadge;
  sessionStateBadge.dataset.tone = info.tone;
  sessionStateText.textContent = hideSessionBadge ? "" : info.text;
  updateActiveMicDisplay();
  updateGeminiLivePhase();
}

function updateGeminiLivePhase() {
  const isPlaying = Boolean(playingTurnId) || performance.now() < playoutEndMs;
  const activeMsg = currentTurnId ? conversationStore.get(currentTurnId) : null;
  let phase = "idle";
  let label = "";

  if (wsConnectionStatus === "disconnected") {
    phase = "disconnected";
    label = "Mất kết nối máy chủ";
  } else if (isPlaying) {
    phase = "playing";
    label = "Đang phát bản dịch…";
  } else if (activeMsg && activeMsg.status === "translating" && !activeMsg.translatedText) {
    phase = "translating";
    label = "Đang dịch…";
  } else if (activeMsg && (activeMsg.status === "transcribing" || activeMsg.status === "translating")) {
    if (activeMsg.speaker === "staff") {
      phase = "staff-speaking";
      label = "Nhân viên đang nói…";
    } else if (activeMsg.speaker === "guest") {
      phase = "guest-speaking";
      label = "Khách hàng đang nói…";
    } else {
      phase = "listening";
      label = "Đang lắng nghe…";
    }
  } else if (audioInitialized && is_audio && !micMuted && !hardwareMicMuted) {
    phase = "listening";
    label = "Đang lắng nghe…";
  }

  document.body.dataset.livePhase = phase;
  if (liveActivityBar && liveActivityText) {
    const show =
      phase !== "idle" &&
      phase !== "listening" &&
      phase !== "playing" &&
      phase !== "translating" &&
      phase !== "disconnected";
    liveActivityBar.classList.toggle("hidden", !show);
    if (show) liveActivityText.textContent = label;
  }
  if (reconnectBtn) {
    reconnectBtn.classList.toggle("hidden", phase !== "disconnected");
  }
}

async function openAudioModal(initialTab = null) {
  if (initialTab) switchSettingsTab(initialTab);
  audioOverlay.classList.remove("hidden");
  if (typeof populateWorkingBranches === "function") populateWorkingBranches();
  await populateAudioDevices();
  syncAllSelects(audioOverlay);
  updateModelDisplay();
  updateSpeakerNote();
  await startModalMicPreview();
}

enhanceAllSelects(document);

// Voice TTS Vietnamese preview player inside the Giọng đọc (TTS) dropdown
let voicePreviewAudio = null;
let voicePreviewState = { voice: null, status: "idle" };
let voicePreviewSeq = 0;
const voiceModernSelect = voiceSelect ? enhanceSelect(voiceSelect) : null;

function stopVoicePreview() {
  voicePreviewSeq += 1;
  if (voicePreviewAudio) {
    try {
      voicePreviewAudio.pause();
      voicePreviewAudio.currentTime = 0;
      voicePreviewAudio.src = "";
    } catch {
      // ignore teardown errors
    }
    voicePreviewAudio = null;
  }
  if (voicePreviewState.status !== "idle" || voicePreviewState.voice !== null) {
    voicePreviewState = { voice: null, status: "idle" };
    if (voiceModernSelect) voiceModernSelect.refreshPreviewStates();
  }
}

async function toggleVoicePreview(voiceName) {
  if (!voiceName) return;
  if (
    voicePreviewState.voice === voiceName &&
    (voicePreviewState.status === "playing" || voicePreviewState.status === "loading")
  ) {
    stopVoicePreview();
    return;
  }

  stopVoicePreview();
  const seq = voicePreviewSeq;
  voicePreviewState = { voice: voiceName, status: "loading" };
  if (voiceModernSelect) voiceModernSelect.refreshPreviewStates();

  const audio = new Audio(`/api/voice-preview/${encodeURIComponent(voiceName)}`);
  audio.preload = "auto";
  voicePreviewAudio = audio;

  audio.addEventListener("playing", () => {
    if (seq !== voicePreviewSeq) return;
    voicePreviewState = { voice: voiceName, status: "playing" };
    if (voiceModernSelect) voiceModernSelect.refreshPreviewStates();
  });
  audio.addEventListener("ended", () => {
    if (seq !== voicePreviewSeq) return;
    stopVoicePreview();
  });
  audio.addEventListener("error", () => {
    if (seq !== voicePreviewSeq) return;
    stopVoicePreview();
  });

  try {
    if (typeof audio.setSinkId === "function" && audioOutputSelect) {
      const sinkId = audioOutputSelect.value || "";
      await audio.setSinkId(sinkId).catch(() => {});
    }
    if (seq !== voicePreviewSeq) return;
    await audio.play();
  } catch (err) {
    if (seq === voicePreviewSeq) {
      console.warn("Voice preview playback failed:", voiceName, err);
      stopVoicePreview();
    }
  }
}

if (voiceModernSelect) {
  voiceModernSelect.setPreviewController({
    getState: (value) =>
      voicePreviewState.voice === value ? voicePreviewState.status : "idle",
    onToggle: (value) => {
      toggleVoicePreview(value);
    },
    onClose: () => {
      stopVoicePreview();
    },
  });
}

const appearanceController = new AppearanceController();

// Mobile native server URL configuration (shown only inside Capacitor Mobile app)
const mobileServerBlock = document.getElementById("mobileServerBlock");
const mobileServerUrlInput = document.getElementById("mobileServerUrlInput");
const mobileServerSaveBtn = document.getElementById("mobileServerSaveBtn");
const mobileServerStatus = document.getElementById("mobileServerStatus");
if (
  window.LiveTranslatorPlatform &&
  window.LiveTranslatorPlatform.isNativeMobile &&
  mobileServerBlock &&
  mobileServerUrlInput &&
  mobileServerSaveBtn
) {
  mobileServerBlock.hidden = false;
  mobileServerUrlInput.value = window.LiveTranslatorPlatform.getServerUrl();
  mobileServerSaveBtn.addEventListener("click", async () => {
    const nextUrl = window.LiveTranslatorPlatform.setServerUrl(mobileServerUrlInput.value);
    if (mobileServerStatus) {
      mobileServerStatus.textContent = "Đang kiểm tra kết nối máy chủ…";
      mobileServerStatus.className = "audio-subnote";
    }
    try {
      const resp = await fetch("/api/health");
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      if (mobileServerStatus) {
        mobileServerStatus.textContent = `Đã kết nối thành công tới ${nextUrl || "máy chủ"}`;
        mobileServerStatus.className = "audio-subnote ok";
      }
      reconnectWithNewLanguage({ preserveMessages: true });
      if (historySidebar) historySidebar.refreshList();
    } catch {
      if (mobileServerStatus) {
        mobileServerStatus.textContent =
          "Không thể kết nối máy chủ này — hãy kiểm tra IP và đảm bảo app Desktop đang chạy.";
        mobileServerStatus.className = "audio-subnote error";
      }
    }
  });
}
guestConnect = new GuestConnectController({
  getSettings: () => ({
    staff: getStaffLangCode(),
    guest: getGuestLangCode(),
    mode: simulMode ? "simul" : "conversation",
    detected: detectedGuestLang ? detectedGuestLang.code : undefined,
  }),
  onGuestAudio: (pcmData) => {
    if (websocket && websocket.readyState === WebSocket.OPEN && is_audio) {
      websocket.send(pcmData);
    }
  },
});

// Live sidebar search filter inside the ChatGPT-style Settings modal
const settingsSearchInput = document.getElementById("settingsSearchInput");
if (settingsSearchInput) {
  settingsSearchInput.addEventListener("input", () => {
    const q = settingsSearchInput.value
      .trim()
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d");
    const items = Array.from(document.querySelectorAll(".settings-nav-item"));
    let firstVisible = null;
    for (const item of items) {
      const hay = (item.textContent + " " + (item.dataset.keywords || ""))
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/đ/g, "d");
      const match = !q || hay.includes(q);
      item.classList.toggle("hidden-by-search", !match);
      if (match && !firstVisible) firstVisible = item;
    }
    if (q && firstVisible && !firstVisible.classList.contains("active")) {
      firstVisible.click();
    }
  });
}

historySidebar = new HistorySidebarController({
  onModeChange: (nextSimul) => {
    if (simulToggle.checked === nextSimul) return;
    simulToggle.checked = nextSimul;
    simulToggle.dispatchEvent(new Event("change"));
  },
  onNewConversation: () => {
    reconnectWithNewLanguage({ preserveMessages: false });
  },
  onLoadConversation: (conv, focusMessageId) => {
    loadHistoricalConversation(conv, focusMessageId);
  },
  getSessionMeta: () => ({
    mode: simulMode ? "simul" : "conversation",
    sourceLang: sourceLangSelect.value || "vi",
    targetLang: targetLangSelect.value || "en",
  }),
});
historySidebar.syncMode(simulMode);
document.getElementById("openAudio").addEventListener("click", () => openAudioModal());
const openDualBtn = document.getElementById("openDual");
if (openDualBtn) {
  openDualBtn.addEventListener("click", () => openAudioModal("connect"));
}
const openAdminUsersMenuBtn = document.getElementById("openAdminUsersMenu");
if (openAdminUsersMenuBtn) {
  openAdminUsersMenuBtn.addEventListener("click", () => {
    document.getElementById("sidebarMenuPopover")?.classList.add("hidden");
    const portalUrl =
      window.LiveTranslatorAuth?.getAdminPortalUrl?.() ||
      "https://live-translator-admin.vercel.app";
    window.open(portalUrl, "_blank", "noopener,noreferrer");
  });
}

// Manual KB sync button inside Settings -> Kho kiến thức + Realtime sync listener
const kbSyncNowBtn = document.getElementById("kbSyncNowBtn");
const kbSyncNowLabel = document.getElementById("kbSyncNowLabel");
if (kbSyncNowBtn) {
  kbSyncNowBtn.addEventListener("click", async () => {
    if (!window.LiveTranslatorAuth?.syncKnowledgeNow) return;
    kbSyncNowBtn.disabled = true;
    if (kbSyncNowLabel) kbSyncNowLabel.textContent = "Đang đồng bộ…";
    try {
      await window.LiveTranslatorAuth.syncKnowledgeNow({ force: true, silent: false });
    } finally {
      kbSyncNowBtn.disabled = false;
      if (kbSyncNowLabel) kbSyncNowLabel.textContent = "Đồng bộ";
    }
  });
}
// Working branch selector inside Settings -> Tổng quan
const workingBranchSelect = document.getElementById("workingBranchSelect");
const workingBranchStatus = document.getElementById("workingBranchStatus");

function populateWorkingBranches(branchesList = null, selectedBranch = null) {
  if (!workingBranchSelect) return;
  const list = Array.isArray(branchesList)
    ? branchesList
    : window.LiveTranslatorAuth?.getAvailableBranches?.() || [];
  const active =
    selectedBranch !== null
      ? String(selectedBranch || "")
      : window.LiveTranslatorAuth?.getActiveBranch?.() || "";

  const unique = new Set(list.filter(Boolean));
  if (active) unique.add(active);

  workingBranchSelect.innerHTML = "";
  const optGlobal = document.createElement("option");
  optGlobal.value = "";
  optGlobal.textContent = "Toàn hệ thống (mặc định)";
  workingBranchSelect.appendChild(optGlobal);

  for (const br of Array.from(unique).sort()) {
    const opt = document.createElement("option");
    opt.value = br;
    opt.textContent = br;
    workingBranchSelect.appendChild(opt);
  }
  workingBranchSelect.value = active;
  syncAllSelects(audioOverlay);
  if (workingBranchStatus) {
    workingBranchStatus.textContent = active
      ? `Đang áp dụng kiến thức: Toàn hệ thống + ${active}`
      : unique.size
        ? "Đang áp dụng kiến thức chuẩn toàn hệ thống"
        : "Chưa có chi nhánh riêng nào trên trang Quản trị (chọn Toàn hệ thống)";
  }
}

if (workingBranchSelect) {
  workingBranchSelect.addEventListener("change", async () => {
    if (!window.LiveTranslatorAuth?.setActiveBranch) return;
    const nextBranch = workingBranchSelect.value || "";
    workingBranchSelect.disabled = true;
    if (workingBranchStatus) {
      workingBranchStatus.textContent = "Đang đồng bộ kho kiến thức chi nhánh…";
    }
    try {
      const res = await window.LiveTranslatorAuth.setActiveBranch(nextBranch, { silent: false });
      if (workingBranchStatus) {
        workingBranchStatus.textContent = res.ok
          ? nextBranch
            ? `Đã đồng bộ xong (v${res.version}) · Toàn hệ thống + ${nextBranch}`
            : `Đã đồng bộ xong (v${res.version}) · Toàn hệ thống`
          : res.detail || "Không thể đồng bộ chi nhánh lúc này.";
      }
    } finally {
      workingBranchSelect.disabled = false;
    }
  });
}

window.addEventListener("lt:branches-updated", (ev) => {
  const d = ev.detail || {};
  populateWorkingBranches(d.branches, d.activeBranch);
});

window.addEventListener("lt:kb-synced", (ev) => {
  const detail = ev.detail || {};
  if (Array.isArray(detail.branches)) {
    populateWorkingBranches(detail.branches, detail.branch);
  }
  if (detail.status) updateKbStatusUi(detail.status);
  if (knowledgeAdmin && audioOverlay && !audioOverlay.classList.contains("hidden")) {
    knowledgeAdmin.load();
  }
});
if (micStatusPill) {
  micStatusPill.addEventListener("click", () => openAudioModal("audio"));
}

// Start operational network calls only after Supabase authentication is verified.
let appBootedForUser = null;
function startAuthenticatedSession() {
  const userKey = window.LiveTranslatorAuth?.getUser?.()?.id || "__noauth__";
  if (appBootedForUser === userKey && websocket && websocket.readyState === WebSocket.OPEN) {
    return;
  }
  appBootedForUser = userKey;
  loadLanguages();
  connectWebsocket();
  historySidebar.refreshList();
  refreshSessionStatus();
}

function stopSessionOnLogout() {
  appBootedForUser = null;
  if (websocket) {
    const old = websocket;
    websocket = null;
    try {
      old.close(1000, "Logged out");
    } catch {
      // ignore
    }
  }
  if (audioOverlay && !audioOverlay.classList.contains("hidden")) {
    audioOverlay.classList.add("hidden");
  }
}

if (window.LiveTranslatorAuth) {
  window.LiveTranslatorAuth.ready.then(() => {
    if (window.LiveTranslatorAuth.isAuthenticated()) {
      startAuthenticatedSession();
    }
  });
  window.LiveTranslatorAuth.onAuthChange(({ event }) => {
    if (event === "login" || event === "ready") {
      startAuthenticatedSession();
    } else if (event === "logout") {
      stopSessionOnLogout();
    }
  });
} else {
  startAuthenticatedSession();
}
