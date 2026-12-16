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
import {
  KB_TOOL_DECLARATIONS,
  buildAutoReplyInstruction,
  resolveAssistantMode,
} from "./knowledge-base.mjs";
import { classifyGeminiError } from "./key-pool.mjs";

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
      assistantMode: "human",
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
    assistantMode: resolveAssistantMode(data.assistantMode),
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

export async function handleLiveWebSocket(
  ws,
  queryParams,
  getGenAiClient,
  knowledgeBase = null,
  poolCtx = {}
) {
  const { keyPool = null, authToken = "" } = poolCtx || {};
  let activeLease = null;
  const failedKeyIds = new Set();
  const recentTurns = []; // Rolling last 8 turns to preserve context across key failover
  const MAX_CONTEXT_TURNS = 8;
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
  const assistantMode = !simul && convo ? setup.assistantMode : "human";
  const kbAutoReply = Boolean(assistantMode === "auto" && knowledgeBase && knowledgeBase.isLoaded());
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

  const trackGuestLanguage = autoConvo && !lockedGuestLang && !kbAutoReply;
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
    if (kbAutoReply) {
      const staffCode = autoConvo ? baseLang : source;
      const guestCode = autoConvo
        ? lastGuestLang || (baseLang === "en" ? "vi" : "en")
        : target;
      return buildAutoReplyInstruction({
        staffLangName: LANGUAGES[staffCode] || staffCode,
        guestLangName: LANGUAGES[guestCode] || guestCode,
        autoDetect: autoConvo,
        kb: knowledgeBase,
        glossaryEntries: glossaryEntries !== null ? glossaryEntries : loadDefaultGlossary(),
      });
    }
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
    if (recentTurns.length && sysInstr) {
      const ctxLines = recentTurns
        .map((t) =>
          [t.input ? `User: ${t.input}` : "", t.output ? `Assistant/Translation: ${t.output}` : ""]
            .filter(Boolean)
            .join(" | ")
        )
        .filter(Boolean)
        .join("\n");
      if (ctxLines) {
        sysInstr =
          `${sysInstr}\n\n[Recent Conversation Context — continue seamlessly from this context without repeating previous answers:]\n${ctxLines}`;
      }
    }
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
      if (kbAutoReply) {
        config.tools = KB_TOOL_DECLARATIONS;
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
    let ai = null;
    if (keyPool) {
      if (!activeLease || (activeLease.keyId && failedKeyIds.has(activeLease.keyId))) {
        activeLease = await keyPool.leaseKey("live", authToken, {
          excludeKeyIds: Array.from(failedKeyIds),
        });
      }
      if (activeLease?.apiKey) {
        ai = keyPool.getGenAiClientForKey(activeLease.apiKey);
      }
    }
    if (!ai) {
      ai = getGenAiClient();
    }
    if (!ai) {
      sendJson({
        textError: "Chưa cấu hình Google API Key. Vào trang Quản trị để thêm API Key vào kho.",
        author: AUTHOR,
      });
      return;
    }

    let turnInputCommitted = [];
    let turnInputPartial = [];
    let turnOutputAccum = "";
    let languageWeights = new Map();
    let goAwaySeen = false;
    let awaitingToolAnswer = false;
    let sessionRef = null;
    let lastUpstreamErr = "";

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
            if (kbAutoReply && msg && msg.toolCall && Array.isArray(msg.toolCall.functionCalls)) {
              const responses = [];
              for (const call of msg.toolCall.functionCalls) {
                if (call.name === "search_knowledge_base") {
                  const query = String((call.args && call.args.query) || "").trim();
                  const result = knowledgeBase.search(query, { topDocs: 4, topScenarios: 2 });
                  sendJson({
                    kbLookup: {
                      query,
                      docs: result.docs.map((d) => ({ title: d.title, kind: d.kind, score: d.score })),
                      scenarios: result.scenarios.map((s) => ({
                        name: s.name,
                        escalateToHuman: s.escalateToHuman,
                      })),
                    },
                    author: AUTHOR,
                  });
                  responses.push({
                    id: call.id,
                    name: call.name,
                    response: { output: result },
                  });
                } else {
                  responses.push({
                    id: call.id,
                    name: call.name,
                    response: { error: `Unknown tool: ${call.name}` },
                  });
                }
              }
              if (responses.length && sessionRef) {
                awaitingToolAnswer = true;
                try {
                  sessionRef.sendToolResponse({ functionResponses: responses });
                } catch (err) {
                  awaitingToolAnswer = false;
                  console.warn("[LiveWS] sendToolResponse error:", err && err.message ? err.message : err);
                }
              }
              return;
            }
            const envelope = envelopeFrom(msg);
            if (!envelope) return;

            // Suppress the empty turnComplete that Gemini Live emits right after a toolCall
            // before it starts streaming the actual spoken answer.
            if (awaitingToolAnswer) {
              const hasOutput = Boolean(
                envelope.content || (envelope.outputTranscription && envelope.outputTranscription.text)
              );
              if (hasOutput) {
                awaitingToolAnswer = false;
              } else if (envelope.turnComplete && !envelope.inputTranscription) {
                return;
              }
            }

            const it = envelope.inputTranscription;
            if (it && it.text) {
              if (it.finished) {
                turnInputCommitted.push(it.text);
                turnInputPartial = [];
              } else {
                turnInputPartial.push(it.text);
              }
              if (trackGuestLanguage) {
                const rawCode =
                  msg.serverContent &&
                  msg.serverContent.inputTranscription &&
                  msg.serverContent.inputTranscription.languageCode;
                const norm = normalizeLanguageCode(rawCode);
                if (norm) {
                  languageWeights.set(norm, (languageWeights.get(norm) || 0) + it.text.length);
                }
              }
            }

            let ot = envelope.outputTranscription;
            if (ot && ot.text && displayPairs.length) {
              ot.text = ot.finished ? rewriter.supersede(ot.text) : rewriter.feed(ot.text);
            }
            if (ot && ot.text) {
              turnOutputAccum = ot.finished ? ot.text : turnOutputAccum + ot.text;
            }
            if ((envelope.turnComplete || envelope.interrupted) && displayPairs.length) {
              const tail = rewriter.flush();
              if (tail) {
                if (!ot) {
                  ot = { text: "", finished: false };
                  envelope.outputTranscription = ot;
                }
                ot.text = (ot.text || "") + tail;
                turnOutputAccum += tail;
              }
            }

            if (envelope.interrupted) {
              turnInputCommitted = [];
              turnInputPartial = [];
              turnOutputAccum = "";
              languageWeights.clear();
            } else if (envelope.turnComplete) {
              const utterance = [...turnInputCommitted, turnInputPartial.join("")].join(" ").trim();
              const outStr = turnOutputAccum.trim();
              if (utterance || outStr) {
                recentTurns.push({ input: utterance.slice(0, 240), output: outStr.slice(0, 240) });
                while (recentTurns.length > MAX_CONTEXT_TURNS) recentTurns.shift();
              }
              turnOutputAccum = "";
              if (trackGuestLanguage) {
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
              } else {
                turnInputCommitted = [];
                turnInputPartial = [];
              }
            }

            sendJson(envelope);

            if (goAwaySeen && envelope.turnComplete) {
              rotateSession(Date.now());
            }
          },
          onerror: (err) => {
            lastUpstreamErr = err && err.message ? err.message : String(err || "");
            console.warn("[LiveWS] upstream error:", lastUpstreamErr);
          },
          onclose: async (evt) => {
            if (closed || rotating || currentSession !== sessionRef) return;
            currentSession = null;
            const reason = String((evt && evt.reason) || lastUpstreamErr || "");
            const info = classifyGeminiError(reason);
            if (info.isKeyError && keyPool && activeLease?.keyId) {
              failedKeyIds.add(activeLease.keyId);
              const nextLease = await keyPool.reportAndFailover(
                activeLease,
                "live",
                authToken,
                reason,
                Array.from(failedKeyIds)
              );
              if (nextLease) {
                activeLease = nextLease;
                retryBackoff = RETRY_BACKOFF_INIT_MS;
                scheduleReconnect(Date.now());
                return;
              }
            }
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
      const errMsg = err && err.message ? err.message : String(err);
      console.warn("[LiveWS] failed to connect:", errMsg);
      const info = classifyGeminiError(err);
      if (info.isKeyError && keyPool && activeLease?.keyId) {
        failedKeyIds.add(activeLease.keyId);
        const nextLease = await keyPool.reportAndFailover(
          activeLease,
          "live",
          authToken,
          err,
          Array.from(failedKeyIds)
        );
        if (nextLease) {
          activeLease = nextLease;
          retryBackoff = RETRY_BACKOFF_INIT_MS;
          scheduleReconnect(replayFromTs);
          return;
        }
      }
      if (/quota|1011/i.test(errMsg)) {
        sendJson({
          textError: "Tạm chạm giới hạn kết nối Gemini Live (quota). Hệ thống sẽ tự kết nối lại sau 15 giây…",
          author: AUTHOR,
        });
        retryBackoff = Math.max(retryBackoff, 15000);
      }
      scheduleReconnect();
    }
  }

  function scheduleReconnect(replayFromTs = null) {
    if (closed || reconnectTimer) return;
    const wait = retryBackoff;
    retryBackoff = Math.min(retryBackoff * 2, Math.max(RETRY_BACKOFF_MAX_MS, wait));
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
