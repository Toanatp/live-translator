/**
 * Translator language catalog, models, voices, glossary helpers, prompts,
 * and script-based language detection (100% parity with app/translator_agent/agent.py).
 */

import fs from "node:fs";
import path from "node:path";
import { ROOT_DIR } from "./config-store.mjs";

export const AUTO_LANG_CODE = "auto";
export const AUTO_LANG_LABEL = "Auto-detect";

export const POPULAR_LANGUAGES = [
  "en", "vi", "ja", "zh", "ko", "ru", "es", "fr", "de", "pt", "hi", "ar",
];

export const LANGUAGES = {
  af: "Afrikaans",
  ak: "Akan",
  sq: "Albanian (Shqip)",
  am: "Amharic (አማርኛ)",
  ar: "Arabic (العربية)",
  hy: "Armenian (Հայերեն)",
  as: "Assamese (অসমীয়া)",
  az: "Azerbaijani (Azərbaycan)",
  eu: "Basque (Euskara)",
  be: "Belarusian (Беларуская)",
  bn: "Bengali (বাংলা)",
  bs: "Bosnian (Bosanski)",
  bg: "Bulgarian (Български)",
  my: "Burmese (မြန်မာ)",
  ca: "Catalan (Català)",
  ceb: "Cebuano",
  zh: "Chinese (中文)",
  hr: "Croatian (Hrvatski)",
  cs: "Czech (Čeština)",
  da: "Danish (Dansk)",
  nl: "Dutch (Nederlands)",
  en: "English",
  et: "Estonian (Eesti)",
  fo: "Faroese (Føroyskt)",
  fil: "Filipino",
  fi: "Finnish (Suomi)",
  fr: "French (Français)",
  gl: "Galician (Galego)",
  ka: "Georgian (ქართული)",
  de: "German (Deutsch)",
  el: "Greek (Ελληνικά)",
  gu: "Gujarati (ગુજરાતી)",
  ha: "Hausa",
  iw: "Hebrew (עברית)",
  hi: "Hindi (हिन्दी)",
  hu: "Hungarian (Magyar)",
  is: "Icelandic (Íslenska)",
  id: "Indonesian (Bahasa Indonesia)",
  ga: "Irish (Gaeilge)",
  it: "Italian (Italiano)",
  ja: "Japanese (日本語)",
  kn: "Kannada (ಕನ್ನಡ)",
  kk: "Kazakh (Қазақ)",
  km: "Khmer (ខ្មែរ)",
  rw: "Kinyarwanda",
  ko: "Korean (한국어)",
  ku: "Kurdish (Kurdî)",
  ky: "Kyrgyz (Кыргызча)",
  lo: "Lao (ລາວ)",
  lv: "Latvian (Latviešu)",
  lt: "Lithuanian (Lietuvių)",
  mk: "Macedonian (Македонски)",
  ms: "Malay (Bahasa Melayu)",
  ml: "Malayalam (മലയാളം)",
  mt: "Maltese (Malti)",
  mi: "Maori (Māori)",
  mr: "Marathi (मराठी)",
  mn: "Mongolian (Монгол)",
  ne: "Nepali (नेपाली)",
  no: "Norwegian (Norsk)",
  or: "Odia (ଓଡ଼ିଆ)",
  om: "Oromo",
  ps: "Pashto (پښتو)",
  fa: "Persian (فارسی)",
  pl: "Polish (Polski)",
  pt: "Portuguese (Português)",
  pa: "Punjabi (ਪੰਜਾਬੀ)",
  qu: "Quechua",
  ro: "Romanian (Română)",
  rm: "Romansh (Rumantsch)",
  ru: "Russian (Русский)",
  sr: "Serbian (Српски)",
  sd: "Sindhi (سنڌي)",
  si: "Sinhala (සිංහල)",
  sk: "Slovak (Slovenčina)",
  sl: "Slovenian (Slovenščina)",
  so: "Somali",
  st: "Southern Sotho (Sesotho)",
  es: "Spanish (Español)",
  sw: "Swahili (Kiswahili)",
  sv: "Swedish (Svenska)",
  tg: "Tajik (Тоҷикӣ)",
  ta: "Tamil (தமிழ்)",
  te: "Telugu (తెలుగు)",
  th: "Thai (ไทย)",
  tn: "Tswana (Setswana)",
  tr: "Turkish (Türkçe)",
  tk: "Turkmen (Türkmen)",
  uk: "Ukrainian (Українська)",
  ur: "Urdu (اردو)",
  uz: "Uzbek (Oʻzbek)",
  vi: "Vietnamese (Tiếng Việt)",
  cy: "Welsh (Cymraeg)",
  fy: "Western Frisian (Frysk)",
  wo: "Wolof",
  yo: "Yoruba (Yorùbá)",
  zu: "Zulu (isiZulu)",
};

export const SIMUL_LANGUAGES = {
  af: "Afrikaans",
  ak: "Akan",
  sq: "Albanian (Shqip)",
  am: "Amharic (አማርኛ)",
  ar: "Arabic (العربية)",
  hy: "Armenian (Հայերեն)",
  az: "Azerbaijani (Azərbaycan)",
  eu: "Basque (Euskara)",
  be: "Belarusian (Беларуская)",
  bn: "Bengali (বাংলা)",
  bg: "Bulgarian (Български)",
  my: "Burmese (မြန်မာ)",
  ca: "Catalan (Català)",
  "zh-Hans": "Chinese Simplified (简体中文)",
  "zh-Hant": "Chinese Traditional (繁體中文)",
  hr: "Croatian (Hrvatski)",
  cs: "Czech (Čeština)",
  da: "Danish (Dansk)",
  nl: "Dutch (Nederlands)",
  en: "English",
  et: "Estonian (Eesti)",
  fil: "Filipino",
  fi: "Finnish (Suomi)",
  fr: "French (Français)",
  gl: "Galician (Galego)",
  ka: "Georgian (ქართული)",
  de: "German (Deutsch)",
  el: "Greek (Ελληνικά)",
  gu: "Gujarati (ગુજરાતી)",
  ha: "Hausa",
  he: "Hebrew (עברית)",
  hi: "Hindi (हिन्दी)",
  hu: "Hungarian (Magyar)",
  is: "Icelandic (Íslenska)",
  id: "Indonesian (Bahasa Indonesia)",
  it: "Italian (Italiano)",
  ja: "Japanese (日本語)",
  jv: "Javanese (Basa Jawa)",
  kn: "Kannada (ಕನ್ನಡ)",
  kk: "Kazakh (Қазақ)",
  km: "Khmer (ខ្មែរ)",
  rw: "Kinyarwanda",
  ko: "Korean (한국어)",
  lo: "Lao (ລາວ)",
  lv: "Latvian (Latviešu)",
  lt: "Lithuanian (Lietuvių)",
  mk: "Macedonian (Македонски)",
  ms: "Malay (Bahasa Melayu)",
  ml: "Malayalam (മലയാളം)",
  mr: "Marathi (मराठी)",
  mn: "Mongolian (Монгол)",
  ne: "Nepali (नेपाली)",
  no: "Norwegian (Norsk)",
  fa: "Persian (فارسی)",
  pl: "Polish (Polski)",
  "pt-BR": "Portuguese - Brazil (Português)",
  "pt-PT": "Portuguese - Portugal (Português)",
  pa: "Punjabi (ਪੰਜਾਬੀ)",
  ro: "Romanian (Română)",
  ru: "Russian (Русский)",
  sr: "Serbian (Српски)",
  sd: "Sindhi (سنڌي)",
  si: "Sinhala (සිංහල)",
  sk: "Slovak (Slovenčina)",
  sl: "Slovenian (Slovenščina)",
  es: "Spanish (Español)",
  su: "Sundanese (Basa Sunda)",
  sw: "Swahili (Kiswahili)",
  sv: "Swedish (Svenska)",
  ta: "Tamil (தமிழ்)",
  te: "Telugu (తెలుగు)",
  th: "Thai (ไทย)",
  tr: "Turkish (Türkçe)",
  uk: "Ukrainian (Українська)",
  ur: "Urdu (اردو)",
  uz: "Uzbek (Oʻzbek)",
  vi: "Vietnamese (Tiếng Việt)",
  zu: "Zulu (isiZulu)",
};

export const SIMUL_POPULAR_LANGUAGES = [
  "en", "vi", "ja", "zh-Hans", "ko", "ru", "es", "fr", "de", "pt-BR", "hi", "ar",
];

const SIMUL_CODE_MAP = {
  iw: "he",
  zh: "zh-Hans",
  pt: "pt-BR",
};

export function simulLanguageCode(code) {
  return SIMUL_CODE_MAP[code] || code;
}

export const MODEL = process.env.DEMO_AGENT_MODEL || "gemini-4-live";
export const SIMUL_MODEL = process.env.DEMO_SIMUL_MODEL || "gemini-4-live-translate";
export const TEXT_TRANSLATION_MODEL =
  process.env.TEXT_TRANSLATION_MODEL ?? "gemini-3-flash-preview";

export const AGENT_MODELS = {
  "gemini-4-live": "Chuẩn xác — Nhạy & hiểu ngữ cảnh sâu (Mặc định)",
  "gemini-3.1-flash-live-preview": "Nhanh — Bản cũ (phản hồi nhanh)",
};
if (!(MODEL in AGENT_MODELS)) {
  AGENT_MODELS[MODEL] = "Mặc định hệ thống";
}

export const SIMUL_MODELS = {
  "gemini-4-live-translate": "Thông minh — Lọc ồn & thuật ngữ (Mặc định)",
  "gemini-3.5-live-translate-preview": "Cơ bản — Bản cũ (không thuật ngữ)",
};
if (!(SIMUL_MODEL in SIMUL_MODELS)) {
  SIMUL_MODELS[SIMUL_MODEL] = "Mặc định hệ thống";
}

const SIMUL_NO_SYS_INSTRUCTION = new Set(["gemini-3.5-live-translate-preview"]);
export const SIMUL_SPEAKER_MATCH_MODELS = new Set(["gemini-4-live-translate"]);

export function simulSupportsGlossary(modelName) {
  return !SIMUL_NO_SYS_INSTRUCTION.has(modelName);
}

export function resolveAgentModel(name) {
  if (!name) return MODEL;
  const cleaned = String(name).trim().toLowerCase();
  for (const candidate of Object.keys(AGENT_MODELS)) {
    if (candidate.toLowerCase() === cleaned) return candidate;
  }
  return MODEL;
}

export function resolveSimulModel(name) {
  if (!name) return SIMUL_MODEL;
  const cleaned = String(name).trim().toLowerCase();
  for (const candidate of Object.keys(SIMUL_MODELS)) {
    if (candidate.toLowerCase() === cleaned) return candidate;
  }
  return SIMUL_MODEL;
}

export const DEFAULT_PAUSE_PRESET = "default";
export const PAUSE_PRESETS = {
  default: "Tự động của AI — Nhạy nhất (Mặc định)",
  fast: "Nhanh (600 ms) — câu ngắn",
  natural: "Tự nhiên (1100 ms) — nghỉ lấy hơi",
  patient: "Nghĩ kỹ (1800 ms) — đọc số, mã máy",
};
export const PAUSE_VAD_PARAMS = {
  fast: { endLow: false, silenceMs: 600, prefixMs: 300 },
  natural: { endLow: true, silenceMs: 1100, prefixMs: 350 },
  patient: { endLow: true, silenceMs: 1800, prefixMs: 400 },
};

export function resolvePausePreset(name) {
  if (!name) return DEFAULT_PAUSE_PRESET;
  const cleaned = String(name).trim().toLowerCase();
  return cleaned in PAUSE_PRESETS ? cleaned : DEFAULT_PAUSE_PRESET;
}

export const VOICES = {
  Zephyr: "Bright",
  Puck: "Upbeat",
  Charon: "Informative",
  Kore: "Firm",
  Fenrir: "Excitable",
  Leda: "Youthful",
  Orus: "Firm",
  Aoede: "Breezy",
  Callirrhoe: "Easy-going",
  Autonoe: "Bright",
  Enceladus: "Breathy",
  Iapetus: "Clear",
  Umbriel: "Easy-going",
  Algieba: "Smooth",
  Despina: "Smooth",
  Erinome: "Clear",
  Algenib: "Gravelly",
  Rasalgethi: "Informative",
  Laomedeia: "Upbeat",
  Achernar: "Soft",
  Alnilam: "Firm",
  Schedar: "Even",
  Gacrux: "Mature",
  Pulcherrima: "Forward",
  Achird: "Friendly",
  Zubenelgenubi: "Casual",
  Vindemiatrix: "Gentle",
  Sadachbia: "Lively",
  Sadaltager: "Knowledgeable",
  Sulafat: "Warm",
};
export const DEFAULT_VOICE = "Puck";

export function resolveVoice(name) {
  if (!name) return DEFAULT_VOICE;
  const cleaned = String(name).trim().toLowerCase();
  for (const voice of Object.keys(VOICES)) {
    if (voice.toLowerCase() === cleaned) return voice;
  }
  return DEFAULT_VOICE;
}

export const PROFESSIONAL_TRANSLATION_GUIDANCE =
  "Use a polite, professional register appropriate to the target language. " +
  "Choose natural forms of address for a service conversation while preserving " +
  "the speaker's exact meaning, facts, numbers, and names.";

const DICT_PATH = path.join(ROOT_DIR, "app", "dict.csv");

function parseCsvLine(line) {
  const fields = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

export function loadDefaultGlossary() {
  if (!fs.existsSync(DICT_PATH)) return [];
  const entries = [];
  const raw = fs.readFileSync(DICT_PATH, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const row = parseCsvLine(line);
    if (row.length < 2) continue;
    const src = (row[0] || "").trim();
    const tgt = (row[1] || "").trim();
    if (!src || !tgt) continue;
    const disp = row.length >= 3 && row[2].trim() ? row[2].trim() : tgt;
    entries.push([src, tgt, disp]);
  }
  return entries;
}

const ECHO_GUARD =
  "Your own translated speech is played through speakers, so the microphone " +
  "may pick it up again. If an utterance is your own earlier output coming " +
  "back — your voice, repeating what you just said — ignore it and stay " +
  "silent instead of translating it. Only translate a human speaker.";

function glossarySection(entries) {
  if (!entries || !entries.length) return "";
  const lines = entries.map(([src, tgt]) => `- ${src} → ${tgt}`).join("\n");
  return (
    "\n\nUse the following glossary for specific terms. Match the source " +
    'term case-insensitively (e.g. "kubernetes", "Kubernetes", and ' +
    '"KUBERNETES" all match a "Kubernetes" entry). When you hear any ' +
    "of these terms, always use the paired translation:\n" +
    lines
  );
}

function glossarySectionBidi(entries) {
  if (!entries || !entries.length) return "";
  const lines = entries.map(([src, tgt]) => `- ${src} ↔ ${tgt}`).join("\n");
  return (
    "\n\nUse the following glossary for specific terms, in either direction. " +
    "Match each term case-insensitively; whenever you hear one side of a pair, " +
    "always render it as the other side in your translation:\n" +
    lines
  );
}

function offLanguageRoute(targetName, avoid = null) {
  const notTheOther = avoid
    ? ` It is especially not ${avoid}: a third language is not a reason to ` +
      `reach for ${avoid}, which you speak only to render what a ` +
      `${targetName} speaker said.`
    : "";
  return (
    "Not every utterance will be in one of those languages. A bystander, a " +
    "nearby conversation, or a speaker who switches to a third language " +
    "still reaches your microphone. When you hear one, translate it into " +
    `${targetName} — the same as you would for any other utterance that was ` +
    `not in ${targetName}. Do not repeat it back in the language it was ` +
    `spoken in.${notTheOther} ` +
    "A name, a loanword, or a technical term shared with another language " +
    "does not decide the matter — judge by the language the sentence as a " +
    "whole is spoken in. "
  );
}

export function buildSystemInstruction(sourceLang = "en", targetLang = "ja", glossaryEntries = null) {
  const sourceName = LANGUAGES[sourceLang] || sourceLang;
  const targetName = LANGUAGES[targetLang] || targetLang;
  const entries = glossaryEntries !== null ? glossaryEntries : loadDefaultGlossary();
  return (
    `You are a real-time translator from ${sourceName} to ${targetName}. ` +
    "Listen to the incoming audio and immediately output the translated " +
    `version in ${targetName}, maintaining the speaker's original tone ` +
    "and urgency. " +
    "Translate only the current utterance. Do not repeat, reference, or " +
    "prepend translations from previous turns. Each spoken segment should " +
    "produce exactly one translation of that segment and nothing else. " +
    offLanguageRoute(targetName) +
    ECHO_GUARD +
    glossarySection(entries)
  );
}

export function buildSimulInstruction(targetLang = "ja", glossaryEntries = null, styleGuidance = "") {
  const entries = glossaryEntries !== null ? glossaryEntries : loadDefaultGlossary();
  if (!entries.length && !styleGuidance) return null;
  const targetCode = simulLanguageCode(targetLang);
  const targetName = SIMUL_LANGUAGES[targetCode] || LANGUAGES[targetLang] || targetLang;
  const sections = [
    `You are translating live speech into ${targetName}, preserving the ` +
      "speaker's natural tone and clarity.",
  ];
  if (styleGuidance) sections.push(styleGuidance);
  if (entries.length) {
    const lines = entries.map(([src, tgt]) => `- ${src} ↔ ${tgt}`).join("\n");
    sections.push(
      "Follow this glossary for specific terms (match case-insensitively; " +
        "when you hear either side of a pair, use the appropriate " +
        `${targetName} form in your translation):\n${lines}`
    );
  }
  return sections.join("\n\n");
}

export function buildConversationInstruction(langA = "en", langB = "ja", glossaryEntries = null) {
  const a = LANGUAGES[langA] || langA;
  const b = LANGUAGES[langB] || langB;
  const entries = glossaryEntries !== null ? glossaryEntries : loadDefaultGlossary();
  return (
    "You are a real-time interpreter for a live, two-way conversation between " +
    `a ${a} speaker and a ${b} speaker. Everything you say comes out in one of ` +
    "those two languages. Every utterance you hear goes down exactly one of " +
    "three routes:\n" +
    `- ${a} in → speak the ${b} translation.\n` +
    `- ${b} in → speak the ${a} translation.\n` +
    `- any other language in → speak the ${b} translation.\n` +
    "Those three collapse into one test, and it is the only one you need: if " +
    `the utterance was in ${b}, reply in ${a}; in every other case, reply in ` +
    `${b}. ${a} is reserved for one job — rendering what a ${b} speaker said. ` +
    "Work out which silently. Everything you say is the translation itself and " +
    "nothing else — never announce, label, or describe what language you heard, " +
    "and never preface a translation with a note about it. " +
    "Speak naturally as their interpreter, preserving the speaker's original " +
    "tone and urgency. " +
    "Translate only the current utterance. Do not repeat, reference, or prepend " +
    "translations from previous turns. Each spoken segment should produce exactly " +
    "one translation of that segment and nothing else. Never translate into the " +
    "same language the utterance was spoken in, and never echo the original. " +
    offLanguageRoute(b, a) +
    ECHO_GUARD +
    glossarySectionBidi(entries)
  );
}

export function buildAutoConversationInstruction(
  baseLang = "vi",
  fallbackGuestLang = null,
  glossaryEntries = null
) {
  const baseName = LANGUAGES[baseLang] || baseLang;
  const defaultCode =
    fallbackGuestLang && fallbackGuestLang in LANGUAGES && fallbackGuestLang !== baseLang
      ? fallbackGuestLang
      : baseLang === "en"
        ? "vi"
        : "en";
  const fallbackName = LANGUAGES[defaultCode] || defaultCode;
  const entries = glossaryEntries !== null ? glossaryEntries : loadDefaultGlossary();
  return (
    `You are a real-time, two-way interpreter between a ${baseName} speaker ` +
    "and a guest who may speak any language.\n" +
    "Follow these two routing rules strictly on every spoken utterance:\n" +
    `1. Utterance NOT in ${baseName} (guest speaking): Immediately speak its ` +
    `translation in ${baseName}, whenever the guest switches languages.\n` +
    `2. Utterance IN ${baseName} (host speaking): Always translate ` +
    `${baseName} into ${fallbackName}. The app sets this reply language ` +
    "for this audio stream. Keep it fixed regardless of previous utterances. " +
    "Judge by the grammar and language of the sentence as a whole: brand " +
    "names, model numbers, or English technical loanwords embedded inside a " +
    `${baseName} sentence (such as 'Soft OLED', 'iPhone 15', 'Face ID') are ` +
    `still ${baseName} speech and must be translated into ${fallbackName}.\n` +
    "Output only the translation itself and nothing else — never announce, " +
    "label, or comment on which language you detected, never answer questions " +
    "as an assistant, and never repeat translations from earlier turns. " +
    "Preserve the speaker's natural tone and urgency. " +
    ECHO_GUARD +
    glossarySectionBidi(entries)
  );
}

// --- Fast script-based language detection & guest-switch filtering ---
const VI_UNIQUE_RE = /[ăâđêôơưĂÂĐÊÔƠƯ\u1ea0-\u1ef9]/g;
const VI_COMMON_WORDS = new Set([
  "anh", "chị", "em", "dạ", "vâng", "không", "được", "của", "này", "thì",
  "là", "có", "cho", "máy", "màn", "hình", "giá", "bảo", "hành", "nhé", "ạ",
]);
const PUNCT_STRIP_RE = /[^\p{L}\p{N}\s]/gu;
const NON_SPACE_SCRIPT_RE =
  /[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af\u0e00-\u0eff\u1780-\u17ff\u1000-\u109f]/g;

const FILLER_PHRASES = new Set([
  "ok", "okay", "yes", "yeah", "yep", "no", "nope", "sure", "good", "fine",
  "alright", "all right", "thank you", "thanks", "thank you very much",
  "thanks a lot", "ok thank you", "okay thank you", "ok thanks",
  "yes thank you", "yes please", "no thanks", "no thank you",
  "sorry", "excuse me", "hello", "hi", "hey", "bye", "goodbye",
]);
const FILLER_TOKENS = new Set([
  "ok", "okay", "yes", "yeah", "yep", "no", "nope", "thank", "thanks", "you",
  "very", "much", "sorry", "hello", "hi", "hey", "bye", "goodbye", "please",
  "sure", "good", "fine", "alright", "uh", "um", "hmm", "ah", "oh",
]);

function countMatches(re, text) {
  const m = text.match(re);
  return m ? m.length : 0;
}

export function looksLikeVietnamese(text) {
  if (!text) return false;
  if (countMatches(VI_UNIQUE_RE, text) >= 2) return true;
  const cleaned = text.toLowerCase().replace(PUNCT_STRIP_RE, " ");
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (!words.length) return false;
  if (countMatches(VI_UNIQUE_RE, text) >= 1 && words.some((w) => VI_COMMON_WORDS.has(w))) {
    return true;
  }
  const viHits = words.filter((w) => VI_COMMON_WORDS.has(w)).length;
  return viHits >= 2 && viHits / words.length >= 0.3;
}

export function detectScriptLanguage(text) {
  if (!text || !text.trim()) return null;
  if (looksLikeVietnamese(text)) return "vi";
  if (countMatches(/[\uac00-\ud7af\u3130-\u318f]/g, text) >= 2) return "ko";
  if (countMatches(/[\u3040-\u309f\u30a0-\u30ff]/g, text) >= 1) return "ja";
  if (countMatches(/[\u4e00-\u9fff]/g, text) >= 2) return "zh";
  if (countMatches(/[\u0e00-\u0e7f]/g, text) >= 2) return "th";
  if (countMatches(/[\u0e80-\u0eff]/g, text) >= 2) return "lo";
  if (countMatches(/[\u1780-\u17ff]/g, text) >= 2) return "km";
  if (countMatches(/[\u1000-\u109f]/g, text) >= 2) return "my";
  if (countMatches(/[\u0370-\u03ff]/g, text) >= 2) return "el";
  if (countMatches(/[\u0590-\u05ff]/g, text) >= 2) return "iw";
  if (countMatches(/[\u0530-\u058f]/g, text) >= 2) return "hy";
  if (countMatches(/[\u10a0-\u10ff]/g, text) >= 2) return "ka";
  return null;
}

export function fallbackCyrillicLanguage(text) {
  if (countMatches(/[\u0400-\u04ff]/g, text) < 3) return null;
  if (/[іїєґІЇЄҐ]/.test(text)) return "uk";
  return "ru";
}

export function shouldConsiderGuestSwitch(text, currentGuestLang) {
  if (!text || !text.trim()) return false;
  const cleaned = text
    .toLowerCase()
    .replace(PUNCT_STRIP_RE, " ")
    .trim()
    .replace(/\s+/g, " ");
  if (!cleaned) return false;
  const tokens = cleaned.split(" ").filter(Boolean);
  const cjkLike = countMatches(NON_SPACE_SCRIPT_RE, text);

  if (currentGuestLang) {
    if (FILLER_PHRASES.has(cleaned)) return false;
    if (tokens.length <= 3 && cjkLike === 0 && tokens.every((t) => FILLER_TOKENS.has(t))) {
      return false;
    }
    return tokens.length >= 4 || cjkLike >= 5;
  }
  return tokens.length >= 2 || cjkLike >= 2 || cleaned.length >= 6;
}
