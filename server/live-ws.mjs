/**
 * WebSocket bridge between browser/mobile audio and the Gemini Live API
 * using the official @google/genai JS SDK (100% parity with app/main.py).
 */

import { EndSensitivity, Modality, Type } from "@google/genai";
import { WebSocket } from "ws";
import {
  AUTO_LANG_CODE,
  DEFAULT_PAUSE_PRESET,
  DEFAULT_VOICE,
  LANGUAGES,
  PAUSE_VAD_PARAMS,
  PROFESSIONAL_TRANSLATION_GUIDANCE,
  SIMUL_SPEAKER_MATCH_MODELS,
  TEXT_TRANSLATION_MODEL,
  buildAutoConversationInstruction,
  buildConversationInstruction,
  buildSimulInstruction,
  buildSystemInstruction,
  detectScriptLanguage,
  fallbackCyrillicLanguage,
  loadDefaultGlossary,
  resolveAgentModel,
  resolvePausePreset,
  resolveSimulModel,
  resolveVoice,
  shouldConsiderGuestSwitch,
  simulLanguageCode,
  simulSupportsGlossary,
} from "./agent.mjs";

const MAX_GLOSSARY_ENTRIES = 1000;
const SETUP_TIMEOUT_MS = 5000;
const RETRY_BACKOFF_INIT_MS = 250;
const RETRY_BACKOFF_MAX_MS = 4000;
const RECENT_AUDIO_MAX_FRAMES = 1250;
const AUTHOR = "live_translator";

const LANG_CODE_ALIASES = {
  he: "iw",
  "zh-cn": "zh",
  "zh-tw": "zh",
  "zh-hans": "zh",
  "zh-hant": "zh",
  "pt-br": "pt",
  "pt-pt": "pt",
  "fil-ph": "fil",
};

function normalizeLanguageCode(code) {
  if (!code || typeof code !== "string") return null;
  const cleaned = code.trim().toLowerCase();
  const primary = cleaned.split("-", 1)[0];
  const resolved = LANG_CODE_ALIASES[cleaned] || LANG_CODE_ALIASES[primary] || primary;
  return resolved in LANGUAGES ? resolved : null;
}

function resolveKnownLang(raw) {
  if (typeof raw !== "string") return null;
  const code = raw.trim();
  return code in LANGUAGES ? code : null;
}

function parseSetup(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    data = null;
  }
  if (!data || typeof data !== "object") {
    return {
      glossary: [],
      voice: DEFAULT_VOICE,
      matchSpeaker: false,
      professionalStyle: false,
      model: null,
      pausePreset: DEFAULT_PAUSE_PRESET,
      manualVad: false,
      lockedGuestLang: null,
      initialGuestLang: null,
    };
  }

  const glossary = [];
  if (Array.isArray(data.glossary)) {
    for (const entry of data.glossary.slice(0, MAX_GLOSSARY_ENTRIES)) {
      if (!entry || typeof entry !== "object") continue;
      const src = String(entry.source || "").trim();
      const tgt = String(entry.target || "").trim();
      if (!src || !tgt) continue;
      const dispRaw = entry.transcription;
      const disp = typeof dispRaw === "string" && dispRaw.trim() ? dispRaw.trim() : tgt;
      glossary.push([src, tgt, disp]);
    }
  }

  return {
    glossary,
    voice: resolveVoice(typeof data.voice === "string" ? data.voice : null),
    matchSpeaker: data.matchSpeaker === true,
    professionalStyle: data.translationStyle === "professional",
    model: typeof data.model === "string" && data.model.trim() ? data.model.trim() : null,
    pausePreset: resolvePausePreset(typeof data.pausePreset === "string" ? data.pausePreset : null),
    manualVad: data.manualVad === true,
    lockedGuestLang: resolveKnownLang(data.lockedGuestLang),
    initialGuestLang: resolveKnownLang(data.initialGuestLang),
  };
}

function buildDisplayMap(entries) {
  const map = new Map();
  for (const [, target, disp] of entries || []) {
    if (target && disp && target !== disp) {
      map.set(target, disp);
    }
  }
  return Array.from(map.entries()).sort((a, b) => b[0].length - a[0].length);
}

class TranscriptRewriter {
  constructor(pairs) {
    this.pairs = pairs || [];
    this.maxLen = this.pairs.reduce((m, [k]) => Math.max(m, k.length), 0);
    this.pending = "";
  }

  _replaceAll(text) {
    let out = text;
    for (const [spoken, disp] of this.pairs) {
      const esc = spoken.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(esc, "gi"), disp);
    }
    return out;
  }

  feed(chunk) {
    if (!this.pairs.length) return chunk;
    const combined = this.pending + chunk;
    const replaced = this._replaceAll(combined);
    const keep = Math.max(0, this.maxLen - 1);
    if (keep === 0 || replaced.length <= keep) {
      this.pending = replaced;
      return "";
    }
    const emit = replaced.slice(0, replaced.length - keep);
    this.pending = replaced.slice(replaced.length - keep);
    return emit;
  }

  supersede(text) {
    this.pending = "";
    return this.pairs.length ? this._replaceAll(text) : text;
  }

  flush() {
    const out = this.pending;
    this.pending = "";
    return out;
  }
}

function envelopeFrom(msg) {
  const out = {};
  const sc = msg && msg.serverContent;
  if (sc) {
    if (sc.turnComplete) out.turnComplete = true;
    if (sc.interrupted) out.interrupted = true;
    if (sc.inputTranscription) {
      out.inputTranscription = {
        text: sc.inputTranscription.text || "",
        finished: Boolean(sc.inputTranscription.finished),
      };
    }
    if (sc.outputTranscription) {
      out.outputTranscription = {
        text: sc.outputTranscription.text || "",
        finished: Boolean(sc.outputTranscription.finished),
      };
    }
    if (sc.modelTurn && Array.isArray(sc.modelTurn.parts) && sc.modelTurn.parts.length) {
      const parts = [];
      for (const p of sc.modelTurn.parts) {
        const pj = {};
        if (p.text !== undefined && p.text !== null) pj.text = p.text;
        if (p.thought) pj.thought = true;
        if (p.inlineData && p.inlineData.data !== undefined && p.inlineData.data !== null) {
          const dataStr =
            typeof p.inlineData.data === "string"
              ? p.inlineData.data
              : Buffer.from(p.inlineData.data).toString("base64");
          pj.inlineData = {
            mimeType: p.inlineData.mimeType || "",
            data: dataStr,
          };
        }
        if (Object.keys(pj).length) parts.push(pj);
      }
      if (parts.length) {
        out.content = { role: "model", parts };
        if (!sc.turnComplete) out.partial = true;
      }
    }
  }
  if (msg && msg.usageMetadata) {
    out.usageMetadata = msg.usageMetadata;
  }
  if (!Object.keys(out).length) return null;
  out.author = AUTHOR;
  return out;
}

function waitForFirstSetup(ws, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.off("message", onMsg);
      ws.off("close", onClose);
      resolve(val);
    };
    const timer = setTimeout(() => done({ timedOut: true }), timeoutMs);
    const onMsg = (raw, isBinary) => {
      if (isBinary) return;
      done({ raw: raw.toString("utf8") });
    };
    const onClose = () => done({ closed: true });
    ws.on("message", onMsg);
    ws.on("close", onClose);
  });
}

const TYPED_TEXT_SUFFIX =
  " Typed user messages are also source material to translate. " +
  "Apply the same language rules to them as to spoken utterances, " +
  "and output only their translation.";

export async function handleLiveWebSocket(ws, queryParams, getGenAiClient) {
  const source = queryParams.get("source") || "en";
  const target = queryParams.get("target") || "ja";
  const simul = queryParams.get("simul") === "true";
  const convo = queryParams.get("convo") === "true";
  const dualReady = queryParams.get("dual_ready") === "true";

  const sendJson = (obj) => {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(obj));
      } catch {
        // ignore closed socket
      }
    }
  };

  const first = await waitForFirstSetup(ws, SETUP_TIMEOUT_MS);
  if (first.closed || ws.readyState !== WebSocket.OPEN) return;

  const setup = first.raw ? parseSetup(first.raw) : parseSetup("");
  const glossaryEntries = first.raw ? setup.glossary : null;
  const voice = setup.voice || DEFAULT_VOICE;
  const styleGuidance = setup.professionalStyle ? PROFESSIONAL_TRANSLATION_GUIDANCE : "";
  const pausePreset = setup.pausePreset || DEFAULT_PAUSE_PRESET;
  const manualVad = Boolean(setup.manualVad && !simul);
  let pttActive = false;

  const displayPairs = buildDisplayMap(
    glossaryEntries !== null ? glossaryEntries : loadDefaultGlossary()
  );
  const rewriter = new TranscriptRewriter(displayPairs);

  const autoConvo = Boolean(
    !simul && convo && (source === AUTO_LANG_CODE || target === AUTO_LANG_CODE)
  );
  let baseLang = autoConvo ? (source === AUTO_LANG_CODE ? target : source) : source;
  if (autoConvo && (baseLang === AUTO_LANG_CODE || !(baseLang in LANGUAGES))) {
    baseLang = "vi";
  }

  const lockedGuestLang =
    autoConvo && setup.lockedGuestLang && setup.lockedGuestLang !== baseLang
      ? setup.lockedGuestLang
      : null;

  let lastGuestLang =
    lockedGuestLang ||
    (autoConvo && setup.initialGuestLang && setup.initialGuestLang !== baseLang
      ? setup.initialGuestLang
      : null);

  const trackGuestLanguage = autoConvo && !lockedGuestLang;
  let guestReplyLang = lastGuestLang || (baseLang === "en" ? "vi" : "en");
  let nextGuestTurn = 0;
  let lastConfirmedGuestTurn = 0;

  let activeModel;
  let targetCode = null;
  let staticInstruction = null;

  if (simul) {
    activeModel = resolveSimulModel(setup.model);
    targetCode = simulLanguageCode(target);
    staticInstruction = simulSupportsGlossary(activeModel)
      ? buildSimulInstruction(target, glossaryEntries, styleGuidance)
      : null;
  } else {
    activeModel = resolveAgentModel(setup.model);
    if (autoConvo) {
      staticInstruction = null;
    } else if (convo) {
      staticInstruction =
        buildConversationInstruction(source, target, glossaryEntries) + TYPED_TEXT_SUFFIX;
    } else {
      staticInstruction =
        buildSystemInstruction(source, target, glossaryEntries) + TYPED_TEXT_SUFFIX;
    }
  }

  const matchSpeaker = Boolean(
    simul && SIMUL_SPEAKER_MATCH_MODELS.has(activeModel) && setup.matchSpeaker
  );

  function currentSystemInstruction() {
    if (simul || !autoConvo) return staticInstruction;
    if (lockedGuestLang) {
      return (
        buildConversationInstruction(lockedGuestLang, baseLang, glossaryEntries) + TYPED_TEXT_SUFFIX
      );
    }
    return (
      buildAutoConversationInstruction(baseLang, lastGuestLang, glossaryEntries) + TYPED_TEXT_SUFFIX
    );
  }

  if (autoConvo && lastGuestLang) {
    sendJson({
      detectedGuestLang: {
        code: lastGuestLang,
        name: LANGUAGES[lastGuestLang],
        locked: Boolean(lockedGuestLang),
      },
      author: AUTHOR,
    });
  }

  async function classifyLanguageCode(text, languageHint) {
    const fast = detectScriptLanguage(text);
    if (fast) return fast;
    if (languageHint) return languageHint;
    const ai = getGenAiClient();
    if (ai && TEXT_TRANSLATION_MODEL) {
      try {
        const resp = await ai.models.generateContent({
          model: TEXT_TRANSLATION_MODEL,
          contents: text.slice(0, 600),
          config: {
            systemInstruction:
              "Identify the predominant language of the user's text. Choose und if there is insufficient evidence.",
            responseMimeType: "text/x.enum",
            responseSchema: {
              type: Type.STRING,
              enum: [...Object.keys(LANGUAGES), "und"],
            },
            maxOutputTokens: 64,
          },
        });
        const raw = (resp.text || "").replace(/[`'"., \r\n]/g, "");
        const code = normalizeLanguageCode(raw);
        if (code) return code;
      } catch {
        // fallback below
      }
    }
    return fallbackCyrillicLanguage(text);
  }

  function buildLiveConfig() {
    const config = {
      responseModalities: [Modality.AUDIO],
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    };
    if (!matchSpeaker) {
      config.speechConfig = {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName: voice },
        },
      };
    }
    let sysInstr = currentSystemInstruction();
    if (simul) {
      config.translationConfig = {
        targetLanguageCode: targetCode,
        echoTargetLanguage: false,
      };
      if (sysInstr) {
        config.systemInstruction = { parts: [{ text: sysInstr }] };
      }
    } else {
      if (styleGuidance && sysInstr) {
        sysInstr = `${sysInstr}\n\n${styleGuidance}`;
      }
      if (sysInstr) {
        config.systemInstruction = { parts: [{ text: sysInstr }] };
      }
      if (manualVad) {
        config.realtimeInputConfig = {
          automaticActivityDetection: { disabled: true },
        };
      } else if (pausePreset && pausePreset !== "default" && PAUSE_VAD_PARAMS[pausePreset]) {
        const { endLow, silenceMs, prefixMs } = PAUSE_VAD_PARAMS[pausePreset];
        config.realtimeInputConfig = {
          automaticActivityDetection: {
            disabled: false,
            endOfSpeechSensitivity: endLow
              ? EndSensitivity.END_SENSITIVITY_LOW
              : EndSensitivity.END_SENSITIVITY_HIGH,
            silenceDurationMs: silenceMs,
            prefixPaddingMs: prefixMs,
          },
        };
      }
    }
    return config;
  }

  let closed = false;
  let currentSession = null;
  let rotating = false;
  let retryBackoff = RETRY_BACKOFF_INIT_MS;
  let reconnectTimer = null;
  const recentAudio = []; // { ts, buf }

  function sendAudioToSession(sess, buf) {
    if (!sess || !buf || !buf.length) return;
    try {
      sess.sendRealtimeInput({
        audio: {
          mimeType: "audio/pcm;rate=16000",
          data: buf.toString("base64"),
        },
      });
    } catch {
      // ignore send errors on closing session
    }
  }

  function sendPttSignal(sess, active) {
    if (!sess) return;
    try {
      if (active) sess.sendRealtimeInput({ activityStart: {} });
      else sess.sendRealtimeInput({ activityEnd: {} });
    } catch {
      // ignore
    }
  }

  async function updateGuestLang(turn, finishedAt, utterance, languageHint) {
    if (!shouldConsiderGuestSwitch(utterance, lastGuestLang)) return;
    const detected = await classifyLanguageCode(utterance, languageHint);
    if (!detected || detected === baseLang || !(detected in LANGUAGES)) return;
    if (turn <= lastConfirmedGuestTurn) return;
    lastConfirmedGuestTurn = turn;
    if (detected === lastGuestLang) return;
    lastGuestLang = detected;
    sendJson({
      detectedGuestLang: {
        code: detected,
        name: LANGUAGES[detected],
        locked: false,
      },
      author: AUTHOR,
    });
    if (detected !== guestReplyLang && !rotating && !closed) {
      guestReplyLang = detected;
      rotateSession(finishedAt);
    }
  }

  async function openLiveSession(replayFromTs = null) {
    if (closed) return;
    const ai = getGenAiClient();
    if (!ai) {
      sendJson({
        textError: "Chưa cấu hình Google API Key. Vào Cài đặt để nhập khóa API.",
        author: AUTHOR,
      });
      return;
    }

    let turnInputCommitted = [];
    let turnInputPartial = [];
    let languageWeights = new Map();
    let goAwaySeen = false;
    let sessionRef = null;

    try {
      const sess = await ai.live.connect({
        model: activeModel,
        config: buildLiveConfig(),
        callbacks: {
          onmessage: (msg) => {
            if (closed || currentSession !== sessionRef) return;
            if (msg && msg.goAway) {
              goAwaySeen = true;
              return;
            }
            const envelope = envelopeFrom(msg);
            if (!envelope) return;

            const it = envelope.inputTranscription;
            if (trackGuestLanguage && it && it.text) {
              if (it.finished) {
                turnInputCommitted.push(it.text);
                turnInputPartial = [];
              } else {
                turnInputPartial.push(it.text);
              }
              const rawCode =
                msg.serverContent &&
                msg.serverContent.inputTranscription &&
                msg.serverContent.inputTranscription.languageCode;
              const norm = normalizeLanguageCode(rawCode);
              if (norm) {
                languageWeights.set(norm, (languageWeights.get(norm) || 0) + it.text.length);
              }
            }

            let ot = envelope.outputTranscription;
            if (ot && ot.text && displayPairs.length) {
              ot.text = ot.finished ? rewriter.supersede(ot.text) : rewriter.feed(ot.text);
            }
            if ((envelope.turnComplete || envelope.interrupted) && displayPairs.length) {
              const tail = rewriter.flush();
              if (tail) {
                if (!ot) {
                  ot = { text: "", finished: false };
                  envelope.outputTranscription = ot;
                }
                ot.text = (ot.text || "") + tail;
              }
            }

            if (envelope.interrupted) {
              turnInputCommitted = [];
              turnInputPartial = [];
              languageWeights.clear();
            } else if (envelope.turnComplete && trackGuestLanguage) {
              const utterance = [...turnInputCommitted, turnInputPartial.join("")].join(" ").trim();
              let bestHint = null;
              let bestWeight = 0;
              for (const [k, w] of languageWeights.entries()) {
                if (w > bestWeight) {
                  bestWeight = w;
                  bestHint = k;
                }
              }
              turnInputCommitted = [];
              turnInputPartial = [];
              languageWeights.clear();
              if (utterance) {
                nextGuestTurn += 1;
                updateGuestLang(nextGuestTurn, Date.now(), utterance, bestHint);
              }
            }

            sendJson(envelope);

            if (goAwaySeen && envelope.turnComplete) {
              rotateSession(Date.now());
            }
          },
          onerror: (err) => {
            console.warn("[LiveWS] upstream error:", err && err.message ? err.message : err);
          },
          onclose: () => {
            if (closed || rotating || currentSession !== sessionRef) return;
            currentSession = null;
            scheduleReconnect(Date.now());
          },
        },
      });

      if (closed) {
        try {
          sess.close();
        } catch {
          // ignore
        }
        return;
      }

      sessionRef = sess;
      currentSession = sess;
      retryBackoff = RETRY_BACKOFF_INIT_MS;

      if (manualVad && pttActive) {
        sendPttSignal(sess, true);
      }

      if (replayFromTs !== null) {
        const missed = recentAudio.filter((f) => f.ts >= replayFromTs).map((f) => f.buf);
        if (missed.length) {
          sendAudioToSession(sess, Buffer.concat(missed));
        }
      }

      if (dualReady) {
        sendJson({ dualReady: true, author: AUTHOR });
      }
    } catch (err) {
      console.warn("[LiveWS] failed to connect:", err && err.message ? err.message : err);
      scheduleReconnect();
    }
  }

  function scheduleReconnect(replayFromTs = null) {
    if (closed || reconnectTimer) return;
    const wait = retryBackoff;
    retryBackoff = Math.min(retryBackoff * 2, RETRY_BACKOFF_MAX_MS);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      openLiveSession(replayFromTs);
    }, wait);
  }

  async function rotateSession(replayFromTs) {
    if (closed || rotating) return;
    rotating = true;
    const old = currentSession;
    currentSession = null;
    if (old) {
      try {
        old.close();
      } catch {
        // ignore
      }
    }
    try {
      await openLiveSession(replayFromTs);
    } finally {
      rotating = false;
    }
  }

  ws.on("message", (rawData, isBinary) => {
    if (closed) return;
    if (isBinary) {
      const buf = Buffer.isBuffer(rawData) ? rawData : Buffer.from(rawData);
      recentAudio.push({ ts: Date.now(), buf });
      if (recentAudio.length > RECENT_AUDIO_MAX_FRAMES) recentAudio.shift();
      if (currentSession && !rotating) {
        sendAudioToSession(currentSession, buf);
      }
      return;
    }
    let payload;
    try {
      payload = JSON.parse(rawData.toString("utf8"));
    } catch {
      return;
    }
    if (!payload || typeof payload !== "object") return;
    if (payload.type === "activityStart" || payload.type === "activityEnd") {
      if (manualVad) {
        pttActive = payload.type === "activityStart";
        if (currentSession && !rotating) {
          sendPttSignal(currentSession, pttActive);
        }
      }
      return;
    }
    if (payload.type === "text") {
      const text = payload.text;
      let error = null;
      if (typeof text !== "string" || !text.trim() || text.length > 10000) {
        error = "Enter between 1 and 10,000 characters.";
      } else if (simul) {
        error = "Switch off Simul to translate typed text.";
      } else if (!currentSession || rotating) {
        error = "The translator is reconnecting. Please try again.";
      } else {
        try {
          currentSession.sendRealtimeInput({ text: text.trim() });
        } catch {
          error = "Could not send text. Please try again.";
        }
      }
      sendJson(error ? { textError: error } : { textAccepted: text.trim() });
    }
  });

  ws.on("close", () => {
    closed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (currentSession) {
      try {
        currentSession.close();
      } catch {
        // ignore
      }
      currentSession = null;
    }
  });

  await openLiveSession(null);
}
