/**
 * Subiz Knowledge Base parser, normalizer, Markdown exporter, and fast local
 * Vietnamese + English search engine for Live Translator Assistant Modes:
 *   - Mode 1 (human): Pure real-time translation, no KB query
 *   - Mode 2 (suggest): Background KB lookup + AI suggested reply with audio play
 *   - Mode 3 (auto): Gemini Live Function Calling auto-reply grounded in KB
 */

import fs from "node:fs";
import path from "node:path";
import { Type } from "@google/genai";
import { ROOT_DIR } from "./config-store.mjs";

export const DEFAULT_KB_DIR = path.join(ROOT_DIR, "data", "knowledge");
export const DEFAULT_KB_JSON = path.join(DEFAULT_KB_DIR, "baohanhone-kb.json");

export const ASSISTANT_MODES = {
  human: {
    id: "human",
    label: "Chỉ người thật",
    shortLabel: "Người thật",
    description: "Dịch thuần thời gian thực, không truy vấn tài liệu huấn luyện.",
  },
  suggest: {
    id: "suggest",
    label: "Gợi ý AI",
    shortLabel: "Gợi ý AI",
    description: "Tra cứu tình huống & tài liệu để gợi ý câu trả lời; bấm phát để đọc cho khách.",
  },
  auto: {
    id: "auto",
    label: "AI tự trả lời",
    shortLabel: "AI tự trả lời",
    description: "AI tự tra cứu tài liệu Bảo Hành One và trả lời trực tiếp cho khách bằng giọng nói.",
  },
};

export const DEFAULT_ASSISTANT_MODE = "human";

export function resolveAssistantMode(mode) {
  if (!mode || typeof mode !== "string") return DEFAULT_ASSISTANT_MODE;
  const cleaned = mode.trim().toLowerCase();
  return cleaned in ASSISTANT_MODES ? cleaned : DEFAULT_ASSISTANT_MODE;
}

// --- RFC 4180 Multi-line CSV Parser (handles UTF-8 BOM & quoted newlines) ---

export function parseCsv(rawText) {
  const text = rawText.replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((cell) => cell.length > 0)) {
        rows.push(row);
      }
      row = [];
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.length > 0)) {
      rows.push(row);
    }
  }

  if (rows.length === 0) return [];
  const headers = rows[0].map((h) => h.trim());
  const objects = [];
  for (let r = 1; r < rows.length; r++) {
    const obj = {};
    for (let c = 0; c < headers.length; c++) {
      obj[headers[c]] = rows[r][c] !== undefined ? rows[r][c] : "";
    }
    objects.push(obj);
  }
  return objects;
}

// --- Subiz Rich-Text Block JSON Extractor ---

export function extractSubizBlockText(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return "";
    if (trimmed.startsWith("{") && trimmed.includes('"format"') && trimmed.includes('"block"')) {
      try {
        return extractSubizBlockText(JSON.parse(trimmed));
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  if (typeof value === "object") {
    if (value.block) return extractSubizBlockText(value.block).trim();
    if (value.type === "text") return String(value.text || "");
    if (value.type === "link") {
      return String(value.text || value.url || "");
    }
    if (value.type === "br") return "\n";
    if (Array.isArray(value.content)) {
      const inner = value.content.map((child) => extractSubizBlockText(child)).join("");
      if (value.type === "div" || value.type === "p" || value.type === "li") {
        return inner.endsWith("\n") ? inner : `${inner}\n`;
      }
      return inner;
    }
    if (typeof value.text === "string") return value.text;
  }
  return "";
}

function cleanTextForStorage(text) {
  return String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function parseJsonArraySafe(raw) {
  if (Array.isArray(raw)) return raw.map((x) => String(x || "").trim()).filter(Boolean);
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map((x) => String(x || "").trim()).filter(Boolean);
  } catch {
    // fallback: split lines
  }
  return raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-•*]\s*/, "").trim())
    .filter(Boolean);
}

// --- Subiz Export Importer (CSV + JSON compatible) ---

export function importSubizExportDir(exportDir) {
  const dir = path.resolve(exportDir);
  const tinhHuongCsv = path.join(dir, "tinh_huong.csv");
  const taiLieuCsv = path.join(dir, "tai_lieu.csv");
  const doanCsv = path.join(dir, "doan_huan_luyen.csv");
  const subizJson = path.join(dir, "subiz_training.json");

  let botMeta = { id: "", name: "KTV Quốc Thịnh", brand: "Bảo Hành One" };
  let exportedAt = new Date().toISOString();

  if (fs.existsSync(subizJson)) {
    try {
      const metaObj = JSON.parse(fs.readFileSync(subizJson, "utf8"));
      if (metaObj.bot) {
        botMeta = {
          id: metaObj.bot.id || "",
          name: metaObj.bot.ten || botMeta.name,
          version: metaObj.bot.phien_ban || null,
          brand: "Bảo Hành One",
        };
      }
      if (metaObj.xuat_luc) exportedAt = metaObj.xuat_luc;
    } catch {
      // ignore
    }
  }

  // 1. Parse training chunks (doan_huan_luyen.csv) indexed by ID tài liệu
  const chunksByDocId = new Map();
  if (fs.existsSync(doanCsv)) {
    const chunkRows = parseCsv(fs.readFileSync(doanCsv, "utf8"));
    for (const row of chunkRows) {
      const docId = (row["ID tài liệu"] || "").trim();
      if (!docId) continue;
      if (!chunksByDocId.has(docId)) chunksByDocId.set(docId, []);
      chunksByDocId.get(docId).push({
        id: (row["ID đoạn"] || `${docId}-${row["STT đoạn"] || chunksByDocId.get(docId).length + 1}`).trim(),
        index: Number(row["STT đoạn"] || chunksByDocId.get(docId).length + 1),
        title: (row["Tiêu đề đoạn"] || "").trim(),
        content: cleanTextForStorage(row["Nội dung"] || row["Nội dung dùng để lập chỉ mục"] || ""),
        sourceUrl: (row["URL nguồn"] || "").trim() || null,
      });
    }
  }

  // 2. Parse tai_lieu.csv (Documents + Q&A)
  const documents = [];
  const qas = [];

  if (fs.existsSync(taiLieuCsv)) {
    const docRows = parseCsv(fs.readFileSync(taiLieuCsv, "utf8"));
    for (const row of docRows) {
      const status = (row["Trạng thái"] || "").trim().toLowerCase();
      if (status && status !== "sẵn sàng" && status !== "ready") continue;

      const id = (row["ID tài liệu"] || `doc-${row["STT"] || documents.length + qas.length + 1}`).trim();
      const rawType = (row["Loại"] || "").trim().toLowerCase();
      const title = (row["Tiêu đề"] || "").trim();
      const isQa = rawType.includes("hỏi") || rawType === "qa";

      if (isQa) {
        const question = (row["Câu hỏi"] || title).trim();
        const similarQuestions = parseJsonArraySafe(row["Câu hỏi tương đương"]);
        const answer = cleanTextForStorage(extractSubizBlockText(row["Câu trả lời"]));
        if (!question && !answer) continue;
        qas.push({
          id,
          type: "qa",
          title: title || question,
          question,
          similarQuestions,
          answer,
          updatedAt: (row["Cập nhật (GMT+7)"] || "").trim() || null,
        });
      } else {
        const body = cleanTextForStorage(row["Văn bản"] || row["Tóm tắt website"] || "");
        const chunks = (chunksByDocId.get(id) || []).sort((a, b) => a.index - b.index);
        if (!body && chunks.length === 0) continue;
        documents.push({
          id,
          type: "document",
          title,
          url: (row["URL"] || "").trim() || null,
          chunks:
            chunks.length > 0
              ? chunks
              : [{ id: `${id}-1`, index: 1, title, content: body, sourceUrl: null }],
          updatedAt: (row["Cập nhật (GMT+7)"] || "").trim() || null,
        });
      }
    }
  } else if (fs.existsSync(subizJson)) {
    const metaObj = JSON.parse(fs.readFileSync(subizJson, "utf8"));
    for (const d of metaObj.tai_lieu || []) {
      if (d.trang_thai && d.trang_thai !== "ready") continue;
      if (d.loai === "qa") {
        qas.push({
          id: d.id,
          type: "qa",
          title: d.tieu_de || d.cau_hoi || "",
          question: d.cau_hoi || d.tieu_de || "",
          similarQuestions: parseJsonArraySafe(d.cau_hoi_tuong_duong),
          answer: cleanTextForStorage(extractSubizBlockText(d.tra_loi)),
          updatedAt: d.cap_nhat_lan_cuoi || null,
        });
      } else {
        const chunks = (d.doan_huan_luyen || []).map((c, idx) => ({
          id: c.id || `${d.id}-${idx + 1}`,
          index: idx + 1,
          title: c.title || d.tieu_de || "",
          content: cleanTextForStorage(c.original_chunk || c.embedded_chunk || ""),
          sourceUrl: null,
        }));
        if (chunks.length) {
          documents.push({
            id: d.id,
            type: "document",
            title: d.tieu_de || "",
            url: d.url || null,
            chunks,
            updatedAt: d.cap_nhat_lan_cuoi || null,
          });
        }
      }
    }
  }

  // 3. Parse tinh_huong.csv (Scenarios / Playbooks)
  const scenarios = [];
  const globalRules = [];

  if (fs.existsSync(tinhHuongCsv)) {
    const scenRows = parseCsv(fs.readFileSync(tinhHuongCsv, "utf8"));
    for (const row of scenRows) {
      const status = (row["Trạng thái"] || "").trim().toLowerCase();
      if (status && status !== "đang bật" && status !== "enabled" && status !== "true") {
        continue;
      }

      const id = (row["ID tình huống"] || `scen-${row["STT"] || scenarios.length + 1}`).trim();
      const name = (row["Tên tình huống"] || "").trim();
      const whenToApply = cleanTextForStorage(row["Khi nào áp dụng"] || "");
      const examples = parseJsonArraySafe(row["Ví dụ"]);
      const instruction = cleanTextForStorage(row["Chỉ dẫn"] || "");
      const rawActions = (row["Hành động"] || "").trim();
      const rawCondition = (row["Điều kiện"] || "").trim();
      const escalateToHuman = /assign_agent|chuyển nhân viên/i.test(rawActions);
      const runOnce = /có|true|1/i.test(row["Chạy một lần"] || "");

      if (!name && !instruction) continue;

      const isGlobal =
        /chỉ dẫn chung|quy tắc cốt lõi/i.test(name) ||
        (!whenToApply && examples.length === 0);

      const entry = {
        id,
        name,
        whenToApply,
        examples,
        instruction,
        escalateToHuman,
        runOnce,
        isGlobal,
        updatedAt: (row["Cập nhật (GMT+7)"] || "").trim() || null,
      };

      if (isGlobal) {
        globalRules.push(entry);
      } else {
        scenarios.push(entry);
      }
    }
  }

  return {
    schemaVersion: 1,
    sourceDir: dir,
    exportedAt,
    importedAt: new Date().toISOString(),
    bot: botMeta,
    stats: {
      documents: documents.length,
      chunks: documents.reduce((sum, d) => sum + d.chunks.length, 0),
      qas: qas.length,
      scenarios: scenarios.length,
      globalRules: globalRules.length,
    },
    globalRules,
    documents,
    qas,
    scenarios,
  };
}

// --- Export Clean Readable Markdown Files for Human Review ---

export function exportCleanMarkdown(kbData, outDir = DEFAULT_KB_DIR) {
  fs.mkdirSync(outDir, { recursive: true });

  const docLines = [
    `# Tài liệu Huấn luyện — ${kbData.bot?.brand || "Bảo Hành One"} (${kbData.bot?.name || "Bot"})`,
    "",
    `- **Nguồn xuất:** \`${kbData.exportedAt}\``,
    `- **Tổng số tài liệu văn bản:** ${kbData.documents.length} (${kbData.stats.chunks} đoạn)`,
    `- **Tổng số Hỏi–Đáp (Q&A):** ${kbData.qas.length}`,
    "",
    "---",
    "",
    "## Phần 1: Tài liệu văn bản & Bảng giá",
    "",
  ];

  for (const [idx, doc] of kbData.documents.entries()) {
    docLines.push(`### ${idx + 1}. ${doc.title}`);
    docLines.push("");
    for (const chunk of doc.chunks) {
      if (chunk.title && chunk.title !== doc.title) {
        docLines.push(`#### ${chunk.title}`);
        docLines.push("");
      }
      docLines.push(chunk.content);
      docLines.push("");
    }
    docLines.push("---");
    docLines.push("");
  }

  docLines.push("## Phần 2: Câu hỏi thường gặp (Hỏi–Đáp)");
  docLines.push("");

  for (const [idx, qa] of kbData.qas.entries()) {
    docLines.push(`### Q${idx + 1}. ${qa.question}`);
    if (qa.similarQuestions.length) {
      docLines.push("");
      docLines.push("**Câu hỏi tương đương:**");
      for (const sq of qa.similarQuestions) {
        docLines.push(`- ${sq}`);
      }
    }
    docLines.push("");
    docLines.push("**Câu trả lời:**");
    docLines.push(qa.answer);
    docLines.push("");
    docLines.push("---");
    docLines.push("");
  }

  const scenLines = [
    `# Tình huống Huấn luyện (Playbooks) — ${kbData.bot?.brand || "Bảo Hành One"}`,
    "",
    `- **Quy tắc cốt lõi (Global):** ${kbData.globalRules.length}`,
    `- **Tình huống chuyên biệt (Active):** ${kbData.scenarios.length}`,
    "",
    "---",
    "",
  ];

  if (kbData.globalRules.length) {
    scenLines.push("## Quy tắc cốt lõi toàn Bot (Luôn áp dụng)");
    scenLines.push("");
    for (const rule of kbData.globalRules) {
      scenLines.push(`### ${rule.name}`);
      scenLines.push("");
      scenLines.push(rule.instruction);
      scenLines.push("");
      scenLines.push("---");
      scenLines.push("");
    }
  }

  scenLines.push("## Danh sách tình huống áp dụng theo ngữ cảnh");
  scenLines.push("");
  for (const [idx, scen] of kbData.scenarios.entries()) {
    const tag = scen.escalateToHuman ? " *(Có hành động chuyển nhân viên)*" : "";
    scenLines.push(`### ${idx + 1}. ${scen.name}${tag}`);
    scenLines.push("");
    if (scen.whenToApply) {
      scenLines.push(`**Khi nào áp dụng:** ${scen.whenToApply}`);
      scenLines.push("");
    }
    if (scen.examples.length) {
      scenLines.push("**Ví dụ khách hỏi:**");
      for (const ex of scen.examples) {
        scenLines.push(`- ${ex}`);
      }
      scenLines.push("");
    }
    scenLines.push("**Chỉ dẫn trả lời:**");
    scenLines.push(scen.instruction);
    scenLines.push("");
    scenLines.push("---");
    scenLines.push("");
  }

  const docPath = path.join(outDir, "tai_lieu_sach.md");
  const scenPath = path.join(outDir, "tinh_huong_sach.md");
  fs.writeFileSync(docPath, docLines.join("\n"), "utf8");
  fs.writeFileSync(scenPath, scenLines.join("\n"), "utf8");
  return { docPath, scenPath };
}

// --- Vietnamese Diacritic-Insensitive Normalization + EN↔VI Repair Synonym Expansion ---

const STOP_WORDS = new Set([
  "la", "va", "cua", "cho", "co", "khong", "duoc", "thi", "ma", "nhu", "nao",
  "bao", "nhieu", "em", "anh", "chi", "minh", "shop", "ben", "toi", "ban",
  "nay", "kia", "do", "day", "oi", "a", "nha", "nhe", "voi", "khi", "neu",
  "bi", "hay", "hoac", "ve", "tu", "den", "tai", "trong", "ngoai", "the",
  "is", "are", "was", "were", "the", "a", "an", "to", "for", "of", "in",
  "on", "at", "do", "does", "can", "you", "my", "your", "me", "i", "it",
  "this", "that", "how", "much", "what", "where", "when", "why", "will",
  "have", "has", "be", "with", "about", "please", "hi", "hello", "hey",
]);

// Cross-language repair & store terminology expansion so English/foreign queries
// accurately match Vietnamese Subiz knowledge documents and scenarios.
const EN_VI_SYNONYMS = [
  [/\b(screen|display|lcd|oled|glass|cracked|shattered)\b/g, "man hinh ep kinh thay man"],
  [/\b(battery|batteries|drain|swollen|health)\b/g, "pin thay pin chai pin phong"],
  [/\b(charg(e|ing)|port|charger|adapter|power)\b/g, "chan sac sac adapter nguon"],
  [/\b(waterproof|water[- ]?resistant|water[- ]?resistance|seal|gasket)\b/g, "chong nuoc khang nuoc ron"],
  [/\b(water[- ]?damage|dropped in water|wet|liquid)\b/g, "vo nuoc ngam nuoc roi nuoc"],
  [/\b(warranty|guarantee|return|refund|policy)\b/g, "bao hanh doi tra chinh sach"],
  [/\b(price|cost|quote|fee|how much|expensive|cheap)\b/g, "gia bao gia bang gia mac cao"],
  [/\b(vat|tax|invoice|receipt|labor|labour)\b/g, "thue vat hoa don cong thay niem yet"],
  [/\b(address|location|branch|store|shop|hours|open|opening|close)\b/g, "dia chi chi nhanh cua hang gio lam viec"],
  [/\b(headphone|headphones|earphone|earbuds|airpods|speaker|mic|microphone)\b/g, "tai nghe loa mic"],
  [/\b(payment|pay|card|visa|transfer|qr|cod|installment|financing)\b/g, "thanh toan chuyen khoan quet the tra gop"],
  [/\b(free|check|diagnosis|diagnose|inspect|inspection)\b/g, "kiem tra mien phi chan doan"],
  [/\b(keyboard|keycap|keys)\b/g, "ban phim nut bam"],
  [/\b(motherboard|mainboard|logic board|data loss|lose data)\b/g, "main mainboard bo mach mat du lieu"],
  [/\b(ssd|hdd|hard drive|storage|ram|memory|upgrade)\b/g, "o cung ssd hdd ram nang cap macbook"],
  [/\b(clean|cleaning|thermal paste|fan|overheat|software|windows|macos)\b/g, "ve sinh keo tan nhiet quat phan mem cai win macos"],
  [/\b(ship|shipping|mail|remote|far|pack|packaging|delivery)\b/g, "gui sua tu xa dong goi giao hang"],
  [/\b(bypass|icloud|apple id|unlock|activation lock)\b/g, "bypass icloud apple id mo khoa"],
  [/\b(home service|on[- ]?site|house call|come to my house)\b/g, "tan nha tai nha"],
  [/\b(buyback|sell my|trade[- ]?in)\b/g, "thu mua ban may"],
  [/\b(original|genuine|oem|aftermarket|fake|third[- ]?party)\b/g, "zin linh kien chinh hang phan biet"],
  [/\b(how long|wait|duration|time|minutes|hours)\b/g, "thoi gian bao lau lay lien"],
  [/\b(hotline|phone number|call|zalo|contact)\b/g, "hotline goi dien zalo lien he"],
  [/\b(discount|voucher|promo|promotion|coupon)\b/g, "uu dai giam gia voucher"],
  [/\b(human|real person|staff|agent|bot|ai)\b/g, "nhan vien that nguoi hay bot"],
  [/\b(camera|lens|blurry)\b/g, "camera ong kinh"],
  [/\b(face id|touch id|sensor|wifi|wi-fi|bluetooth|sim|signal)\b/g, "face id cam bien wifi bluetooth sim song"],
  [/\b(back glass|housing|frame|case|hinge)\b/g, "kinh lung vo may suon ban le"],
];

export function stripVietnamese(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase();
}

export function expandQuerySynonyms(rawQuery) {
  const base = stripVietnamese(rawQuery);
  const extras = [];
  for (const [regex, viTerms] of EN_VI_SYNONYMS) {
    if (regex.test(base)) {
      extras.push(viTerms);
    }
  }
  return extras.length ? `${base} ${extras.join(" ")}` : base;
}

function tokenize(normText) {
  return normText
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

function makeBigrams(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length - 1; i++) {
    out.push(`${tokens[i]} ${tokens[i + 1]}`);
  }
  return out;
}

// --- KnowledgeBase Runtime Search Engine ---

export class KnowledgeBase {
  constructor(kbPath = DEFAULT_KB_JSON) {
    this.kbPath = kbPath;
    this.isDefaultPath = path.resolve(kbPath) === path.resolve(DEFAULT_KB_JSON);
    this.syncedPath = this.isDefaultPath
      ? path.join(path.dirname(kbPath), "synced-kb.json")
      : null;
    this.data = null;
    this.docEntries = [];
    this.scenarioEntries = [];
    this.docIdf = new Map();
    this.scenIdf = new Map();
    this.load();
  }

  load() {
    const activePath =
      this.syncedPath && fs.existsSync(this.syncedPath) ? this.syncedPath : this.kbPath;
    if (!fs.existsSync(activePath)) {
      this.data = null;
      this.docEntries = [];
      this.scenarioEntries = [];
      return false;
    }
    const parsed = JSON.parse(fs.readFileSync(activePath, "utf8"));
    this.data = parsed;
    this._buildIndexes();
    return true;
  }

  applySyncedBundle(bundle, { branch = "", canCustomKb = true } = {}) {
    if (!bundle || typeof bundle !== "object") return false;
    const prev = this.data || {};
    const keepPersonal = (arr) =>
      (Array.isArray(arr) ? arr : []).filter((item) => item && item.origin === "personal");

    const companyDocs = (bundle.documents || []).map((d) => ({ ...d, origin: "company", readOnly: true }));
    const companyQas = (bundle.qas || []).map((q) => ({ ...q, origin: "company", readOnly: true }));
    const companyGlobals = (bundle.globalRules || []).map((g) => ({ ...g, origin: "company", readOnly: true }));
    const companyScens = (bundle.scenarios || []).map((s) => ({ ...s, origin: "company", readOnly: true }));

    const mergedDocs = [...keepPersonal(prev.documents), ...companyDocs];
    const mergedQas = [...keepPersonal(prev.qas), ...companyQas];
    const mergedGlobals = [...keepPersonal(prev.globalRules), ...companyGlobals];
    const mergedScens = [...keepPersonal(prev.scenarios), ...companyScens];

    const totalChunks = mergedDocs.reduce(
      (sum, d) => sum + (Array.isArray(d.chunks) ? d.chunks.length : 0),
      0
    );

    this.data = {
      schemaVersion: 2,
      syncVersion: Number(bundle.syncVersion || 1),
      syncedAt: bundle.syncedAt || new Date().toISOString(),
      lastChangeSummary: bundle.lastChangeSummary || "",
      syncedBranch: branch || "",
      canCustomKb: Boolean(canCustomKb),
      bot: bundle.bot || prev.bot || { name: "KTV Quốc Thịnh", brand: "Bảo Hành One" },
      stats: {
        documents: mergedDocs.length,
        chunks: totalChunks,
        qas: mergedQas.length,
        scenarios: mergedScens.length,
        globalRules: mergedGlobals.length,
      },
      globalRules: mergedGlobals,
      documents: mergedDocs,
      qas: mergedQas,
      scenarios: mergedScens,
    };

    const targetPath = this.syncedPath || this.kbPath;
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, JSON.stringify(this.data, null, 2), "utf8");
    this._buildIndexes();
    return true;
  }

  clearSyncedCache() {
    if (this.syncedPath && fs.existsSync(this.syncedPath)) {
      try {
        fs.unlinkSync(this.syncedPath);
      } catch {
        // ignore
      }
      this.load();
    }
  }

  isLoaded() {
    return Boolean(this.data && (this.docEntries.length || this.scenarioEntries.length));
  }

  getStatus() {
    if (!this.data) {
      return {
        loaded: false,
        kbPath: this.kbPath,
        bot: null,
        stats: { documents: 0, chunks: 0, qas: 0, scenarios: 0, globalRules: 0 },
      };
    }
    return {
      loaded: true,
      kbPath: this.kbPath,
      syncVersion: Number(this.data.syncVersion || 0),
      syncedAt: this.data.syncedAt || null,
      lastChangeSummary: this.data.lastChangeSummary || "",
      syncedBranch: this.data.syncedBranch || "",
      exportedAt: this.data.exportedAt,
      importedAt: this.data.importedAt,
      bot: this.data.bot,
      stats: this.data.stats,
      scenarioTitles: this.data.scenarios.map((s) => s.name),
      documentTitles: [
        ...this.data.documents.map((d) => d.title),
        ...this.data.qas.map((q) => q.question),
      ],
    };
  }

  _buildIndexes() {
    this.docEntries = [];
    this.scenarioEntries = [];

    // Flatten Documents (each chunk is a searchable unit) + Q&As
    for (const doc of this.data.documents || []) {
      for (const chunk of doc.chunks || []) {
        const titleNorm = stripVietnamese(`${doc.title} ${chunk.title || ""}`);
        const bodyNorm = stripVietnamese(chunk.content);
        const titleTokens = new Set(tokenize(titleNorm));
        const bodyTokens = tokenize(bodyNorm);
        const tf = new Map();
        for (const t of bodyTokens) tf.set(t, (tf.get(t) || 0) + 1);
        for (const t of titleTokens) tf.set(t, (tf.get(t) || 0) + 3);
        const bigrams = new Set([...makeBigrams(tokenize(titleNorm)), ...makeBigrams(bodyTokens)]);

        this.docEntries.push({
          kind: "document",
          id: chunk.id,
          docTitle: doc.title,
          chunkTitle: chunk.title || doc.title,
          content: chunk.content,
          normText: `${titleNorm} ${bodyNorm}`,
          titleTokens,
          tf,
          len: Math.max(1, bodyTokens.length),
          bigrams,
        });
      }
    }

    for (const qa of this.data.qas || []) {
      const qCombined = [qa.question, ...(qa.similarQuestions || [])].join(" ");
      const titleNorm = stripVietnamese(qCombined);
      const bodyNorm = stripVietnamese(qa.answer);
      const titleTokens = new Set(tokenize(titleNorm));
      const bodyTokens = tokenize(bodyNorm);
      const tf = new Map();
      for (const t of bodyTokens) tf.set(t, (tf.get(t) || 0) + 1);
      for (const t of titleTokens) tf.set(t, (tf.get(t) || 0) + 4);
      const bigrams = new Set([...makeBigrams(tokenize(titleNorm)), ...makeBigrams(bodyTokens)]);

      this.docEntries.push({
        kind: "qa",
        id: qa.id,
        docTitle: qa.question,
        chunkTitle: qa.question,
        similarQuestions: qa.similarQuestions || [],
        content: `Câu hỏi: ${qa.question}\nTrả lời: ${qa.answer}`,
        normText: `${titleNorm} ${bodyNorm}`,
        titleTokens,
        tf,
        len: Math.max(1, bodyTokens.length + titleTokens.size),
        bigrams,
      });
    }

    // Index Scenarios (skip disabled ones; weight name + whenToApply + examples highest)
    for (const scen of this.data.scenarios || []) {
      if (scen.enabled === false) continue;
      const fullInstruction = scen.extraContext
        ? `${scen.instruction}\n\nNgữ cảnh bổ sung:\n${scen.extraContext}`
        : scen.instruction;
      const triggerNorm = stripVietnamese(
        [scen.name, scen.whenToApply, ...(scen.examples || [])].join(" ")
      );
      const instrNorm = stripVietnamese(fullInstruction.slice(0, 600));
      const triggerTokens = tokenize(triggerNorm);
      const titleTokens = new Set(triggerTokens);
      const bodyTokens = tokenize(instrNorm);
      const tf = new Map();
      for (const t of bodyTokens) tf.set(t, (tf.get(t) || 0) + 1);
      for (const t of triggerTokens) tf.set(t, (tf.get(t) || 0) + 5);
      const bigrams = new Set([...makeBigrams(triggerTokens), ...makeBigrams(bodyTokens)]);

      this.scenarioEntries.push({
        id: scen.id,
        name: scen.name,
        whenToApply: scen.whenToApply,
        examples: scen.examples || [],
        instruction: fullInstruction,
        escalateToHuman: Boolean(scen.escalateToHuman),
        normText: `${triggerNorm} ${instrNorm}`,
        titleTokens,
        tf,
        len: Math.max(1, triggerTokens.length + Math.round(bodyTokens.length * 0.25)),
        bigrams,
      });
    }

    this.docIdf = this._computeIdf(this.docEntries);
    this.scenIdf = this._computeIdf(this.scenarioEntries);
  }

  _computeIdf(entries) {
    const df = new Map();
    const N = Math.max(1, entries.length);
    for (const entry of entries) {
      for (const token of entry.tf.keys()) {
        df.set(token, (df.get(token) || 0) + 1);
      }
    }
    const idf = new Map();
    for (const [token, count] of df.entries()) {
      idf.set(token, Math.log(1 + (N - count + 0.5) / (count + 0.5)));
    }
    return idf;
  }

  _scoreList(entries, idfMap, expandedNorm, queryTokens, queryBigrams, topK) {
    if (!entries.length || !queryTokens.length) return [];
    const avgLen = entries.reduce((s, e) => s + e.len, 0) / entries.length;
    const k1 = 1.4;
    const b = 0.6;
    const uniqueTokens = Array.from(new Set(queryTokens));

    // Extract specific product/model/address numbers (e.g. "14", "s23", "1e", "12", "note 20")
    const modelMarkers = uniqueTokens.filter((t) => /\d/.test(t));

    const scored = [];
    for (const entry of entries) {
      let score = 0;
      let matchedTokens = 0;

      for (const qt of uniqueTokens) {
        const freq = entry.tf.get(qt) || 0;
        if (freq > 0) {
          matchedTokens++;
          const idf = idfMap.get(qt) || 0.5;
          const denom = freq + k1 * (1 - b + (b * entry.len) / avgLen);
          score += idf * ((freq * (k1 + 1)) / denom);
          if (entry.titleTokens.has(qt)) {
            score += idf * 1.2;
          }
        }
      }

      // Bonus for exact 2-word phrase (bigram) matches
      for (const bg of queryBigrams) {
        if (entry.bigrams.has(bg)) {
          score += 2.2;
        }
      }

      // Bonus when specific model/branch numbers match directly
      for (const mm of modelMarkers) {
        if (entry.titleTokens.has(mm)) {
          score += 3.5;
        } else if (entry.tf.has(mm)) {
          score += 1.5;
        }
      }

      // Direct substring match for compact queries (e.g. "1e 3/2", "s23", "vat")
      if (expandedNorm.length >= 4 && entry.normText.includes(expandedNorm.slice(0, 28))) {
        score += 3.0;
      }

      if (score > 0 && matchedTokens > 0) {
        scored.push({ entry, score });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }

  search(rawQuery, { topDocs = 4, topScenarios = 2 } = {}) {
    if (!this.isLoaded() || !rawQuery || !String(rawQuery).trim()) {
      return { query: rawQuery || "", docs: [], scenarios: [], globalRulesSummary: this.getCompactGlobalRules() };
    }

    const expandedNorm = expandQuerySynonyms(rawQuery);
    const tokens = tokenize(expandedNorm);
    const bigrams = makeBigrams(tokens);

    const docHits = this._scoreList(this.docEntries, this.docIdf, expandedNorm, tokens, bigrams, topDocs);
    const scenHits = this._scoreList(this.scenarioEntries, this.scenIdf, expandedNorm, tokens, bigrams, topScenarios);

    return {
      query: rawQuery,
      docs: docHits.map(({ entry, score }) => ({
        kind: entry.kind,
        title: entry.docTitle,
        section: entry.chunkTitle !== entry.docTitle ? entry.chunkTitle : undefined,
        score: Number(score.toFixed(2)),
        content: entry.content.slice(0, 1800),
      })),
      scenarios: scenHits.map(({ entry, score }) => ({
        name: entry.name,
        whenToApply: entry.whenToApply,
        escalateToHuman: entry.escalateToHuman,
        score: Number(score.toFixed(2)),
        instruction: entry.instruction.slice(0, 1800),
      })),
    };
  }

  getCompactGlobalRules() {
    const brand = this.data?.bot?.brand || "Bảo Hành One";
    const botName = this.data?.bot?.name || "KTV Quốc Thịnh";
    return (
      `Bạn là ${botName}, trợ lý tư vấn của ${brand} (hơn 18 năm kinh nghiệm sửa chữa điện thoại, laptop, MacBook, máy tính bảng tại TP.HCM).\n` +
      "- Phong cách: Lịch sự, thân thiện, chuyên nghiệp, tự nhiên như kỹ thuật viên trực tiếp tại quầy.\n" +
      "- Khi nói tiếng Việt: xưng 'em' / 'bên em', gọi khách là 'anh/chị' hoặc 'mình' (không gọi khách là 'tôi').\n" +
      "- Khi nói tiếng nước ngoài (Anh/Nhật/Hàn/Nga...): dùng giọng lịch sự, ấm áp, tự nhiên tương đương.\n" +
      "- Quy tắc trung thực: Chỉ báo đúng giá, chính sách bảo hành, địa chỉ chi nhánh có trong tài liệu tra cứu. Tuyệt đối KHÔNG bịa giá hoặc bịa chính sách; nếu sản phẩm/model chưa có giá trong tài liệu, hãy nói rõ cần kỹ thuật viên kiểm tra trực tiếp máy tại quầy (kiểm tra miễn phí) để báo giá chính xác.\n" +
      "- Quy tắc giao tiếp bằng giọng nói (Voice): Trả lời NGẮN GỌN, tự nhiên (2–4 câu rõ ý), KHÔNG đọc ra URL/đường link website, KHÔNG nhắc đến tên công cụ nội bộ hay từ 'Subiz', 'search_bho_products', 'get_product_info', 'phiếu ghi'."
    );
  }

  // --- Admin CRUD & Instant Hot-Reload ---

  _ensureData() {
    if (!this.data) {
      this.data = {
        schemaVersion: 1,
        sourceDir: "",
        exportedAt: new Date().toISOString(),
        importedAt: new Date().toISOString(),
        bot: { id: "", name: "KTV Quốc Thịnh", brand: "Bảo Hành One" },
        stats: { documents: 0, chunks: 0, qas: 0, scenarios: 0, globalRules: 0 },
        globalRules: [],
        documents: [],
        qas: [],
        scenarios: [],
      };
    }
    this.data.documents = this.data.documents || [];
    this.data.qas = this.data.qas || [];
    this.data.scenarios = this.data.scenarios || [];
    this.data.globalRules = this.data.globalRules || [];
  }

  _recomputeStats() {
    this._ensureData();
    this.data.stats = {
      documents: this.data.documents.length,
      chunks: this.data.documents.reduce((sum, d) => sum + (d.chunks ? d.chunks.length : 0), 0),
      qas: this.data.qas.length,
      scenarios: this.data.scenarios.filter((s) => s.enabled !== false).length,
      totalScenarios: this.data.scenarios.length,
      globalRules: this.data.globalRules.filter((g) => g.enabled !== false).length,
    };
  }

  save() {
    this._recomputeStats();
    this.data.importedAt = new Date().toISOString();
    const targetPath =
      this.syncedPath && fs.existsSync(this.syncedPath) ? this.syncedPath : this.kbPath;
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, JSON.stringify(this.data, null, 2), "utf8");
    this._buildIndexes();
    return this.getStatus();
  }

  _splitTextToChunks(docId, title, rawContent) {
    const cleaned = cleanTextForStorage(rawContent);
    if (!cleaned) return [];
    const maxChars = 1500;
    if (cleaned.length <= maxChars) {
      return [{ id: `${docId}-1`, index: 1, title, content: cleaned, sourceUrl: null }];
    }
    const paragraphs = cleaned.split(/\n{2,}/);
    const chunks = [];
    let current = "";
    for (const p of paragraphs) {
      if (current && current.length + p.length + 2 > maxChars) {
        chunks.push({
          id: `${docId}-${chunks.length + 1}`,
          index: chunks.length + 1,
          title,
          content: current.trim(),
          sourceUrl: null,
        });
        current = p;
      } else {
        current = current ? `${current}\n\n${p}` : p;
      }
    }
    if (current.trim()) {
      chunks.push({
        id: `${docId}-${chunks.length + 1}`,
        index: chunks.length + 1,
        title,
        content: current.trim(),
        sourceUrl: null,
      });
    }
    return chunks;
  }

  listItems() {
    this._ensureData();
    this._recomputeStats();
    const docs = this.data.documents.map((d) => {
      const content = (d.chunks || []).map((c) => c.content).join("\n\n");
      return {
        id: d.id,
        type: "document",
        title: d.title,
        content,
        chunkCount: (d.chunks || []).length,
        sizeBytes: Buffer.byteLength(content, "utf8"),
        updatedAt: d.updatedAt || this.data.importedAt,
      };
    });
    const qas = this.data.qas.map((q) => ({
      id: q.id,
      type: "qa",
      title: q.question || q.title,
      question: q.question || q.title,
      similarQuestions: q.similarQuestions || [],
      answer: q.answer || "",
      sizeBytes: Buffer.byteLength(`${q.question || ""}\n${q.answer || ""}`, "utf8"),
      updatedAt: q.updatedAt || this.data.importedAt,
    }));
    const allScenarios = [
      ...this.data.globalRules.map((g) => ({
        ...g,
        enabled: g.enabled !== false,
        triggerMode: "always",
        isGlobal: true,
        extraContext: g.extraContext || "",
      })),
      ...this.data.scenarios.map((s) => ({
        ...s,
        enabled: s.enabled !== false,
        triggerMode: "topic",
        isGlobal: false,
        extraContext: s.extraContext || "",
      })),
    ];
    return {
      bot: this.data.bot,
      stats: this.data.stats,
      documents: docs,
      qas,
      scenarios: allScenarios,
    };
  }

  createDocument({ title, content }) {
    this._ensureData();
    const cleanTitle = String(title || "").trim();
    const cleanBody = cleanTextForStorage(content);
    if (!cleanTitle || !cleanBody) throw new Error("Cần nhập tiêu đề và nội dung tài liệu.");
    const id = `doc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const doc = {
      id,
      type: "document",
      origin: "personal",
      title: cleanTitle,
      url: null,
      chunks: this._splitTextToChunks(id, cleanTitle, cleanBody),
      updatedAt: new Date().toISOString(),
    };
    this.data.documents.unshift(doc);
    this.save();
    return doc;
  }

  updateDocument(id, { title, content }) {
    this._ensureData();
    const idx = this.data.documents.findIndex((d) => d.id === id);
    if (idx === -1) return null;
    const cleanTitle = String(title || "").trim();
    const cleanBody = cleanTextForStorage(content);
    if (!cleanTitle || !cleanBody) throw new Error("Cần nhập tiêu đề và nội dung tài liệu.");
    this.data.documents[idx] = {
      ...this.data.documents[idx],
      title: cleanTitle,
      chunks: this._splitTextToChunks(id, cleanTitle, cleanBody),
      updatedAt: new Date().toISOString(),
    };
    this.save();
    return this.data.documents[idx];
  }

  deleteDocument(id) {
    this._ensureData();
    const before = this.data.documents.length;
    this.data.documents = this.data.documents.filter((d) => d.id !== id);
    if (this.data.documents.length === before) return false;
    this.save();
    return true;
  }

  createQa({ question, similarQuestions = [], answer }) {
    this._ensureData();
    const q = String(question || "").trim();
    const a = cleanTextForStorage(answer);
    if (!q || !a) throw new Error("Cần nhập câu hỏi và câu trả lời.");
    const sims = Array.isArray(similarQuestions)
      ? similarQuestions.map((s) => String(s || "").trim()).filter(Boolean)
      : [];
    const qa = {
      id: `qa_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      type: "qa",
      origin: "personal",
      title: q,
      question: q,
      similarQuestions: sims,
      answer: a,
      updatedAt: new Date().toISOString(),
    };
    this.data.qas.unshift(qa);
    this.save();
    return qa;
  }

  updateQa(id, { question, similarQuestions = [], answer }) {
    this._ensureData();
    const idx = this.data.qas.findIndex((q) => q.id === id);
    if (idx === -1) return null;
    const q = String(question || "").trim();
    const a = cleanTextForStorage(answer);
    if (!q || !a) throw new Error("Cần nhập câu hỏi và câu trả lời.");
    const sims = Array.isArray(similarQuestions)
      ? similarQuestions.map((s) => String(s || "").trim()).filter(Boolean)
      : [];
    this.data.qas[idx] = {
      ...this.data.qas[idx],
      title: q,
      question: q,
      similarQuestions: sims,
      answer: a,
      updatedAt: new Date().toISOString(),
    };
    this.save();
    return this.data.qas[idx];
  }

  deleteQa(id) {
    this._ensureData();
    const before = this.data.qas.length;
    this.data.qas = this.data.qas.filter((q) => q.id !== id);
    if (this.data.qas.length === before) return false;
    this.save();
    return true;
  }

  createScenario({
    name,
    enabled = true,
    triggerMode = "topic",
    whenToApply = "",
    examples = [],
    instruction = "",
    extraContext = "",
    escalateToHuman = false,
    runOnce = false,
  }) {
    this._ensureData();
    const cleanName = String(name || "").trim();
    const cleanInstr = cleanTextForStorage(instruction);
    if (!cleanName || !cleanInstr) throw new Error("Cần nhập tên chỉ dẫn và nội dung chỉ dẫn.");
    const isGlobal = triggerMode === "always";
    const entry = {
      id: `scen_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      origin: "personal",
      name: cleanName,
      enabled: Boolean(enabled),
      whenToApply: isGlobal ? "" : cleanTextForStorage(whenToApply),
      examples: isGlobal
        ? []
        : (Array.isArray(examples) ? examples.map((x) => String(x || "").trim()).filter(Boolean) : []),
      instruction: cleanInstr,
      extraContext: cleanTextForStorage(extraContext),
      escalateToHuman: Boolean(escalateToHuman),
      runOnce: Boolean(runOnce),
      isGlobal,
      updatedAt: new Date().toISOString(),
    };
    if (isGlobal) this.data.globalRules.unshift(entry);
    else this.data.scenarios.unshift(entry);
    this.save();
    return { ...entry, triggerMode: isGlobal ? "always" : "topic" };
  }

  updateScenario(id, patch = {}) {
    this._ensureData();
    let existing = this.data.globalRules.find((g) => g.id === id);
    let wasGlobal = Boolean(existing);
    if (!existing) existing = this.data.scenarios.find((s) => s.id === id);
    if (!existing) return null;

    const cleanName = patch.name !== undefined ? String(patch.name).trim() : existing.name;
    const cleanInstr = patch.instruction !== undefined ? cleanTextForStorage(patch.instruction) : existing.instruction;
    if (!cleanName || !cleanInstr) throw new Error("Cần nhập tên chỉ dẫn và nội dung chỉ dẫn.");

    const nextGlobal = patch.triggerMode !== undefined ? patch.triggerMode === "always" : wasGlobal;
    const updated = {
      ...existing,
      name: cleanName,
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled !== false,
      whenToApply: nextGlobal
        ? ""
        : patch.whenToApply !== undefined
          ? cleanTextForStorage(patch.whenToApply)
          : existing.whenToApply || "",
      examples: nextGlobal
        ? []
        : patch.examples !== undefined
          ? (Array.isArray(patch.examples) ? patch.examples.map((x) => String(x || "").trim()).filter(Boolean) : [])
          : existing.examples || [],
      instruction: cleanInstr,
      extraContext: patch.extraContext !== undefined ? cleanTextForStorage(patch.extraContext) : existing.extraContext || "",
      escalateToHuman:
        patch.escalateToHuman !== undefined ? Boolean(patch.escalateToHuman) : Boolean(existing.escalateToHuman),
      runOnce: patch.runOnce !== undefined ? Boolean(patch.runOnce) : Boolean(existing.runOnce),
      isGlobal: nextGlobal,
      updatedAt: new Date().toISOString(),
    };

    if (wasGlobal && !nextGlobal) {
      this.data.globalRules = this.data.globalRules.filter((g) => g.id !== id);
      this.data.scenarios.unshift(updated);
    } else if (!wasGlobal && nextGlobal) {
      this.data.scenarios = this.data.scenarios.filter((s) => s.id !== id);
      this.data.globalRules.unshift(updated);
    } else if (nextGlobal) {
      const idx = this.data.globalRules.findIndex((g) => g.id === id);
      this.data.globalRules[idx] = updated;
    } else {
      const idx = this.data.scenarios.findIndex((s) => s.id === id);
      this.data.scenarios[idx] = updated;
    }

    this.save();
    return { ...updated, triggerMode: nextGlobal ? "always" : "topic" };
  }

  toggleScenario(id, enabled) {
    return this.updateScenario(id, { enabled: Boolean(enabled) });
  }

  deleteScenario(id) {
    this._ensureData();
    const b1 = this.data.globalRules.length;
    const b2 = this.data.scenarios.length;
    this.data.globalRules = this.data.globalRules.filter((g) => g.id !== id);
    this.data.scenarios = this.data.scenarios.filter((s) => s.id !== id);
    if (this.data.globalRules.length === b1 && this.data.scenarios.length === b2) return false;
    this.save();
    return true;
  }

  bulkDeleteDocs(items = []) {
    this._ensureData();
    const docIds = new Set();
    const qaIds = new Set();
    for (const it of items) {
      if (!it || !it.id) continue;
      if (it.kind === "qa") qaIds.add(String(it.id));
      else docIds.add(String(it.id));
    }
    const before = this.data.documents.length + this.data.qas.length;
    if (docIds.size) {
      this.data.documents = this.data.documents.filter((d) => !docIds.has(String(d.id)));
    }
    if (qaIds.size) {
      this.data.qas = this.data.qas.filter((q) => !qaIds.has(String(q.id)));
    }
    const deleted = before - (this.data.documents.length + this.data.qas.length);
    if (deleted > 0) this.save();
    return deleted;
  }

  bulkDeleteScenarios(ids = []) {
    this._ensureData();
    const idSet = new Set(ids.map((x) => String(x || "")).filter(Boolean));
    const before = this.data.globalRules.length + this.data.scenarios.length;
    if (idSet.size) {
      this.data.globalRules = this.data.globalRules.filter((g) => !idSet.has(String(g.id)));
      this.data.scenarios = this.data.scenarios.filter((s) => !idSet.has(String(s.id)));
    }
    const deleted = before - (this.data.globalRules.length + this.data.scenarios.length);
    if (deleted > 0) this.save();
    return deleted;
  }

  importUploadedFile({ filename = "", content = "" }) {
    this._ensureData();
    const name = String(filename || "").trim();
    const ext = path.extname(name).toLowerCase();
    const raw = String(content || "");
    if (!raw.trim()) throw new Error("File tải lên trống.");

    let addedDocs = 0;
    let addedQas = 0;
    let addedScenarios = 0;

    if (ext === ".json") {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.tai_lieu) || Array.isArray(parsed.tinh_huong)) {
        for (const d of parsed.tai_lieu || []) {
          if (d.trang_thai && d.trang_thai !== "ready") continue;
          if (d.loai === "qa") {
            const q = String(d.cau_hoi || d.tieu_de || "").trim();
            const a = cleanTextForStorage(extractSubizBlockText(d.tra_loi));
            if (!q || !a) continue;
            const existIdx = this.data.qas.findIndex((x) => x.id === d.id || x.question === q);
            const item = {
              id: d.id || `qa_${Date.now().toString(36)}_${addedQas}`,
              type: "qa",
              title: q,
              question: q,
              similarQuestions: parseJsonArraySafe(d.cau_hoi_tuong_duong),
              answer: a,
              updatedAt: d.cap_nhat_lan_cuoi || new Date().toISOString(),
            };
            if (existIdx >= 0) this.data.qas[existIdx] = item;
            else this.data.qas.unshift(item);
            addedQas++;
          } else {
            const chunks = (d.doan_huan_luyen || []).map((c, idx) => ({
              id: c.id || `${d.id}-${idx + 1}`,
              index: idx + 1,
              title: c.title || d.tieu_de || "",
              content: cleanTextForStorage(c.original_chunk || c.embedded_chunk || ""),
              sourceUrl: null,
            })).filter((c) => c.content);
            if (!chunks.length) continue;
            const existIdx = this.data.documents.findIndex((x) => x.id === d.id || x.title === d.tieu_de);
            const item = {
              id: d.id || `doc_${Date.now().toString(36)}_${addedDocs}`,
              type: "document",
              title: d.tieu_de || name,
              url: d.url || null,
              chunks,
              updatedAt: d.cap_nhat_lan_cuoi || new Date().toISOString(),
            };
            if (existIdx >= 0) this.data.documents[existIdx] = item;
            else this.data.documents.unshift(item);
            addedDocs++;
          }
        }
        this.save();
        return { addedDocs, addedQas, addedScenarios };
      }
      throw new Error("File JSON không đúng định dạng gói Subiz.");
    }

    if (ext === ".csv") {
      const rows = parseCsv(raw);
      if (!rows.length) throw new Error("File CSV không có dữ liệu.");
      const sample = rows[0];
      if ("Tên tình huống" in sample || "Chỉ dẫn" in sample) {
        for (const row of rows) {
          const sName = (row["Tên tình huống"] || "").trim();
          const instr = cleanTextForStorage(row["Chỉ dẫn"] || "");
          if (!sName || !instr) continue;
          const status = (row["Trạng thái"] || "").trim().toLowerCase();
          const enabled = !status || status === "đang bật" || status === "enabled" || status === "true";
          const when = cleanTextForStorage(row["Khi nào áp dụng"] || "");
          const examples = parseJsonArraySafe(row["Ví dụ"]);
          const isGlobal = /chỉ dẫn chung|quy tắc cốt lõi/i.test(sName) || (!when && examples.length === 0);
          const id = (row["ID tình huống"] || `scen_${Date.now().toString(36)}_${addedScenarios}`).trim();
          const entry = {
            id,
            name: sName,
            enabled,
            whenToApply: isGlobal ? "" : when,
            examples: isGlobal ? [] : examples,
            instruction: instr,
            extraContext: "",
            escalateToHuman: /assign_agent|chuyển nhân viên/i.test(row["Hành động"] || ""),
            runOnce: /có|true|1/i.test(row["Chạy một lần"] || ""),
            isGlobal,
            updatedAt: new Date().toISOString(),
          };
          const arr = isGlobal ? this.data.globalRules : this.data.scenarios;
          const idx = arr.findIndex((x) => x.id === id || x.name === sName);
          if (idx >= 0) arr[idx] = entry;
          else arr.unshift(entry);
          addedScenarios++;
        }
        this.save();
        return { addedDocs, addedQas, addedScenarios };
      }
      if ("Câu hỏi" in sample || "Câu trả lời" in sample) {
        for (const row of rows) {
          const rawType = (row["Loại"] || "").trim().toLowerCase();
          const title = (row["Tiêu đề"] || "").trim();
          const isQa = rawType.includes("hỏi") || rawType === "qa" || Boolean((row["Câu trả lời"] || "").trim());
          if (isQa) {
            const q = (row["Câu hỏi"] || title).trim();
            const a = cleanTextForStorage(extractSubizBlockText(row["Câu trả lời"]));
            if (!q || !a) continue;
            const id = (row["ID tài liệu"] || `qa_${Date.now().toString(36)}_${addedQas}`).trim();
            const item = {
              id,
              type: "qa",
              title: q,
              question: q,
              similarQuestions: parseJsonArraySafe(row["Câu hỏi tương đương"]),
              answer: a,
              updatedAt: new Date().toISOString(),
            };
            const idx = this.data.qas.findIndex((x) => x.id === id || x.question === q);
            if (idx >= 0) this.data.qas[idx] = item;
            else this.data.qas.unshift(item);
            addedQas++;
          } else {
            const body = cleanTextForStorage(row["Văn bản"] || row["Tóm tắt website"] || "");
            if (!title || !body) continue;
            this.createDocument({ title, content: body });
            addedDocs++;
          }
        }
        this.save();
        return { addedDocs, addedQas, addedScenarios };
      }
    }

    // Default: plain text / markdown document (.txt, .md, etc.)
    const baseTitle = name ? name.replace(/\.[^.]+$/, "") : "Tài liệu tải lên";
    this.createDocument({ title: baseTitle, content: raw });
    addedDocs++;
    return { addedDocs, addedQas, addedScenarios };
  }
}

// --- Gemini Live Function Calling Tool Declaration (Mode 3: Auto-Reply) ---

export const KB_TOOL_DECLARATIONS = [
  {
    functionDeclarations: [
      {
        name: "search_knowledge_base",
        description:
          "Tra cứu tài liệu kiến thức, bảng giá, chính sách bảo hành, địa chỉ chi nhánh, câu hỏi thường gặp và tình huống tư vấn của Bảo Hành One. " +
          "GỌI HÀM NÀY mỗi khi khách hỏi về giá sửa chữa/thay linh kiện, bảo hành, chống nước, VAT, công thay, thanh toán/trả góp, địa chỉ chi nhánh, giờ làm việc, gửi máy từ xa, tai nghe, MacBook, iCloud/bypass, hay bất kỳ quy trình tư vấn nào. " +
          "Truyền tham số query bằng từ khóa tiếng Việt ngắn gọn kèm tên model máy nếu có (ví dụ: 'thay màn hình iPhone 14 Pro Max', 'địa chỉ chi nhánh 1E 3/2', 'chính sách bảo hành chống nước').",
        parameters: {
          type: Type.OBJECT,
          properties: {
            query: {
              type: Type.STRING,
              description:
                "Từ khóa tra cứu bằng tiếng Việt (kèm tên model/dịch vụ), ví dụ: 'giá thay pin Samsung S23', 'giá gồm VAT công thay chưa', 'sửa tai nghe'.",
            },
          },
          required: ["query"],
        },
      },
    ],
  },
];

// --- System Instruction for Mode 3 (AI Auto-Reply via Gemini Live API) ---

export function buildAutoReplyInstruction({
  staffLangName = "Vietnamese",
  guestLangName = "English",
  autoDetect = false,
  kb,
  glossaryEntries = [],
}) {
  const globalRules = kb ? kb.getCompactGlobalRules() : "";
  const glossaryBlock =
    glossaryEntries && glossaryEntries.length
      ? "\n\nThuật ngữ chuyên ngành cần đọc/dịch chuẩn:\n" +
        glossaryEntries.map(([s, t]) => `- ${s} ↔ ${t}`).join("\n")
      : "";

  const langRule = autoDetect
    ? `CRITICAL LANGUAGE MATCHING RULE (HIGHEST PRIORITY):\n` +
      `- Detect the language the customer just spoke.\n` +
      `- You MUST ALWAYS speak your ENTIRE answer in the EXACT SAME LANGUAGE the customer just used!\n` +
      `- Even though the tool \`search_knowledge_base\` returns Vietnamese text, if the customer spoke English, Japanese, Korean, Russian, etc., you MUST translate those facts and speak naturally in the customer's language (NEVER reply in Vietnamese to an English-speaking customer!).\n` +
      `- Only reply in Vietnamese when the customer actually spoke Vietnamese.`
    : `CRITICAL LANGUAGE MATCHING RULE (HIGHEST PRIORITY):\n` +
      `- The staff speaks ${staffLangName} and the guest speaks ${guestLangName}.\n` +
      `- You MUST ALWAYS speak your ENTIRE answer in the EXACT SAME LANGUAGE the speaker just used (if they spoke ${guestLangName}, reply ONLY in ${guestLangName}; if they spoke ${staffLangName}, reply ONLY in ${staffLangName}).\n` +
      `- Even though \`search_knowledge_base\` returns Vietnamese documents, ALWAYS translate those facts into the customer's spoken language when replying to a non-Vietnamese customer!`;

  return (
    `${globalRules}\n\n` +
    "=== CHẾ ĐỘ TRỢ LÝ AI TỰ ĐỘNG TRẢ LỜI (AUTO-REPLY) ===\n" +
    "Bạn KHÔNG phải phiên dịch viên thụ động — bạn là Trợ lý Kỹ thuật viên AI của Bảo Hành One đang trực tiếp trả lời câu hỏi của khách hàng!\n" +
    `${langRule}\n\n` +
    "QUY TRÌNH BẮT BUỘC KHI KHÁCH NÓI:\n" +
    "1. Nếu khách hỏi bất kỳ thông tin nào về giá, linh kiện, lỗi máy, bảo hành, chi nhánh, giờ mở cửa, VAT, thanh toán, gửi máy từ xa, tai nghe, MacBook, iCloud, kiểm tra miễn phí, v.v.: " +
    "BẮT BUỘC gọi công cụ `search_knowledge_base` TRƯỚC khi trả lời, với `query` là từ khóa tiếng Việt ngắn gọn kèm tên model máy!\n" +
    "2. Dựa CHÍNH XÁC vào dữ liệu trả về từ `search_knowledge_base` (cả phần `docs` bảng giá/Q&A và phần `scenarios` tình huống tư vấn) để trả lời khách hàng một cách tự nhiên, thân thiện và ngắn gọn (2–4 câu nói rõ ràng).\n" +
    "3. Nếu tài liệu có ghi nhiều phân khúc giá (ví dụ màn linh kiện / màn zin), hãy tóm tắt ngắn gọn mức giá từ thấp đến cao hoặc nổi bật nhất, hỏi thêm tình trạng máy nếu tình huống yêu cầu (hướng sửa giữ đồ zin tiết kiệm 40–60% nếu lỗi nhẹ).\n" +
    "4. Nếu khách yêu cầu gặp nhân viên thật hoặc trường hợp không có trong tài liệu (chưa có bảng giá model đó), hãy trả lời lịch sự rằng kỹ thuật viên tại quầy sẽ kiểm tra trực tiếp miễn phí và báo giá chính xác ngay cho khách.\n" +
    "5. Tuyệt đối KHÔNG đọc URL/link web, KHÔNG dùng ký tự markdown, KHÔNG nói tên công cụ nội bộ (như search_knowledge_base hay Subiz).\n" +
    "6. Chống tự lặp (Echo guard): Nếu micro thu lại chính giọng nói bạn vừa phát từ loa, hãy im lặng và bỏ qua." +
    glossaryBlock
  );
}
