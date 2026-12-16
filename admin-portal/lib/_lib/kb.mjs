import crypto from "node:crypto";

export function makeKbId(prefix, seedText = "") {
  const slug = String(seedText || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const rand = crypto.randomBytes(3).toString("hex");
  return `${prefix}-${slug || "item"}-${rand}`;
}

export function chunkDocumentText(id, title, content, maxChars = 1200) {
  const clean = String(content || "").trim();
  if (!clean) return [];
  const paragraphs = clean.split(/\n{2,}/);
  const chunks = [];
  let buf = "";
  const flush = () => {
    const t = buf.trim();
    if (!t) return;
    chunks.push({
      id: `${id}#${chunks.length}`,
      index: chunks.length,
      title: String(title || ""),
      content: t,
      sourceUrl: "",
    });
    buf = "";
  };
  for (const para of paragraphs) {
    if (buf.length + para.length + 2 > maxChars && buf.length > 0) flush();
    if (para.length > maxChars) {
      let rest = para;
      while (rest.length > maxChars) {
        buf = rest.slice(0, maxChars);
        flush();
        rest = rest.slice(maxChars);
      }
      buf = rest;
    } else {
      buf = buf ? `${buf}\n\n${para}` : para;
    }
  }
  flush();
  return chunks;
}

export async function bumpKbVersion(supabaseAdmin, summary, { branch = "", updatedBy = "" } = {}) {
  const { data: rows } = await supabaseAdmin
    .from("kb_sync_meta")
    .select("*")
    .eq("id", "default")
    .limit(1);
  const cur = rows && rows[0] ? rows[0] : { version: 0, bot_name: "KTV Quốc Thịnh", bot_brand: "Bảo Hành One" };
  const nextVersion = Number(cur.version || 0) + 1;
  const nowIso = new Date().toISOString();
  const { data: updated, error } = await supabaseAdmin
    .from("kb_sync_meta")
    .upsert({
      id: "default",
      version: nextVersion,
      bot_name: cur.bot_name || "KTV Quốc Thịnh",
      bot_brand: cur.bot_brand || "Bảo Hành One",
      last_change_summary: String(summary || "Cập nhật kho kiến thức").slice(0, 220),
      changed_branch: String(branch || "").trim(),
      updated_by: String(updatedBy || ""),
      updated_at: nowIso,
    })
    .select("*")
    .single();
  if (error) throw new Error(error.message);
  return updated;
}

export function formatAdminItem(row) {
  return {
    id: row.id,
    kind: row.kind === "qa" ? "qa" : "document",
    title: row.title || "",
    question: row.question || "",
    similarQuestions: Array.isArray(row.similar_questions) ? row.similar_questions : [],
    answer: row.answer || "",
    content: row.content || "",
    sourceFile: row.source_file || "",
    scope: row.scope === "branch" ? "branch" : "global",
    branch: row.branch || "",
    enabled: row.enabled !== false,
    updatedBy: row.updated_by || "",
    updatedAt: row.updated_at || row.created_at || null,
  };
}

export function formatAdminScenario(row) {
  return {
    id: row.id,
    name: row.name || "",
    triggerMode: row.trigger_mode === "always" ? "always" : "topic",
    whenToApply: row.when_to_apply || "",
    instruction: row.instruction || "",
    examples: Array.isArray(row.examples) ? row.examples : [],
    escalateToHuman: Boolean(row.escalate_to_human),
    scope: row.scope === "branch" ? "branch" : "global",
    branch: row.branch || "",
    enabled: row.enabled !== false,
    updatedBy: row.updated_by || "",
    updatedAt: row.updated_at || row.created_at || null,
  };
}

export function buildSyncBundle(items, scenarios, meta) {
  const documents = [];
  const qas = [];
  for (const row of items || []) {
    if (row.enabled === false) continue;
    if (row.kind === "qa") {
      qas.push({
        id: row.id,
        type: "qa",
        title: row.title || row.question || "",
        question: row.question || row.title || "",
        similarQuestions: Array.isArray(row.similar_questions) ? row.similar_questions : [],
        answer: row.answer || "",
        scope: row.scope || "global",
        branch: row.branch || "",
        enabled: true,
        updatedAt: row.updated_at || null,
      });
    } else {
      documents.push({
        id: row.id,
        type: "document",
        title: row.title || "",
        url: row.source_file || "",
        scope: row.scope || "global",
        branch: row.branch || "",
        enabled: true,
        chunks: chunkDocumentText(row.id, row.title, row.content),
        updatedAt: row.updated_at || null,
      });
    }
  }

  const globalRules = [];
  const topicScenarios = [];
  for (const row of scenarios || []) {
    if (row.enabled === false) continue;
    const obj = {
      id: row.id,
      name: row.name || "",
      whenToApply: row.when_to_apply || "",
      examples: Array.isArray(row.examples) ? row.examples : [],
      instruction: row.instruction || "",
      escalateToHuman: Boolean(row.escalate_to_human),
      isGlobal: row.trigger_mode === "always",
      scope: row.scope || "global",
      branch: row.branch || "",
      enabled: true,
      updatedAt: row.updated_at || null,
    };
    if (row.trigger_mode === "always") globalRules.push(obj);
    else topicScenarios.push(obj);
  }

  return {
    schemaVersion: 2,
    syncVersion: Number(meta?.version || 1),
    lastChangeSummary: meta?.last_change_summary || "",
    syncedAt: new Date().toISOString(),
    bot: {
      name: meta?.bot_name || "KTV Quốc Thịnh",
      brand: meta?.bot_brand || "Bảo Hành One",
    },
    globalRules,
    documents,
    qas,
    scenarios: topicScenarios,
  };
}

function normText(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase();
}

function tokenize(s) {
  return normText(s)
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
}

export function searchKbQuick(items, scenarios, query, { topDocs = 4, topScenarios = 2 } = {}) {
  const qNorm = normText(query);
  const qTokens = tokenize(query);
  if (!qTokens.length) return { docs: [], scenarios: [] };

  const scoreText = (hay) => {
    const h = normText(hay);
    let score = 0;
    if (qNorm.length >= 4 && h.includes(qNorm)) score += 10;
    for (const tok of qTokens) {
      if (h.includes(tok)) score += tok.length >= 4 ? 2.5 : 1.2;
    }
    return score;
  };

  const docHits = [];
  for (const item of items || []) {
    if (item.enabled === false) continue;
    const text =
      item.kind === "qa"
        ? `${item.question} ${(item.similar_questions || []).join(" ")} ${item.answer}`
        : `${item.title} ${item.content}`;
    const score = scoreText(text) + (item.scope === "branch" ? 0.8 : 0);
    if (score > 0) {
      docHits.push({
        id: item.id,
        kind: item.kind,
        scope: item.scope || "global",
        branch: item.branch || "",
        title: item.kind === "qa" ? item.question || item.title : item.title,
        content:
          item.kind === "qa"
            ? `Câu hỏi: ${item.question}\nTrả lời: ${item.answer}`
            : String(item.content || "").slice(0, 1500),
        score,
      });
    }
  }
  docHits.sort((a, b) => b.score - a.score);

  const scenHits = [];
  for (const sc of scenarios || []) {
    if (sc.enabled === false || sc.trigger_mode === "always") continue;
    const hay = `${sc.name} ${sc.when_to_apply} ${(sc.examples || []).join(" ")}`;
    const score = scoreText(hay) + (sc.scope === "branch" ? 0.6 : 0);
    if (score > 0) {
      scenHits.push({
        id: sc.id,
        name: sc.name,
        scope: sc.scope || "global",
        branch: sc.branch || "",
        whenToApply: sc.when_to_apply,
        instruction: sc.instruction,
        escalateToHuman: Boolean(sc.escalate_to_human),
        score,
      });
    }
  }
  scenHits.sort((a, b) => b.score - a.score);

  return {
    docs: docHits.slice(0, topDocs),
    scenarios: scenHits.slice(0, topScenarios),
  };
}
