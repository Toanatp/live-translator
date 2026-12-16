/**
 * One-time idempotent migration of data/knowledge/baohanhone-kb.json -> Supabase (kb_items, kb_scenarios, kb_sync_meta).
 */
import fs from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import dotenv from "dotenv";
import { ROOT_DIR } from "../server/config-store.mjs";

const envPath = path.join(ROOT_DIR, ".env");
if (fs.existsSync(envPath)) dotenv.config({ path: envPath, override: false });

const supabaseUrl = String(process.env.SUPABASE_URL || "").trim();
const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
if (!supabaseUrl || !serviceKey) {
  console.error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env");
  process.exit(1);
}

const supabase = createClient(supabaseUrl, serviceKey, {
  auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
});

const kbPath = path.join(ROOT_DIR, "data", "knowledge", "baohanhone-kb.json");
const raw = JSON.parse(fs.readFileSync(kbPath, "utf8"));

const itemRows = [];
for (const d of raw.documents || []) {
  const content = Array.isArray(d.chunks)
    ? d.chunks.map((c) => String(c?.content || "").trim()).filter(Boolean).join("\n\n")
    : String(d.content || "").trim();
  itemRows.push({
    id: String(d.id),
    kind: "document",
    title: String(d.title || "Tài liệu không tiêu đề"),
    question: "",
    similar_questions: [],
    answer: "",
    content,
    source_file: String(d.url || ""),
    scope: "global",
    branch: "",
    enabled: d.enabled !== false,
    updated_by: "system-migration",
  });
}

for (const q of raw.qas || []) {
  itemRows.push({
    id: String(q.id),
    kind: "qa",
    title: String(q.title || q.question || "Hỏi - Đáp"),
    question: String(q.question || q.title || ""),
    similar_questions: Array.isArray(q.similarQuestions) ? q.similarQuestions : [],
    answer: String(q.answer || ""),
    content: "",
    source_file: "",
    scope: "global",
    branch: "",
    enabled: q.enabled !== false,
    updated_by: "system-migration",
  });
}

const scenRows = [];
for (const g of raw.globalRules || []) {
  scenRows.push({
    id: String(g.id),
    name: String(g.name || "Quy tắc cốt lõi"),
    trigger_mode: "always",
    when_to_apply: String(g.whenToApply || "Luôn áp dụng cho mọi câu trả lời"),
    instruction: String(g.instruction || ""),
    examples: Array.isArray(g.examples) ? g.examples : [],
    escalate_to_human: Boolean(g.escalateToHuman),
    scope: "global",
    branch: "",
    enabled: g.enabled !== false,
    updated_by: "system-migration",
  });
}

for (const s of raw.scenarios || []) {
  scenRows.push({
    id: String(s.id),
    name: String(s.name || "Tình huống"),
    trigger_mode: s.isGlobal ? "always" : "topic",
    when_to_apply: String(s.whenToApply || ""),
    instruction: String(s.instruction || ""),
    examples: Array.isArray(s.examples) ? s.examples : [],
    escalate_to_human: Boolean(s.escalateToHuman),
    scope: "global",
    branch: "",
    enabled: s.enabled !== false,
    updated_by: "system-migration",
  });
}

async function run() {
  if (itemRows.length) {
    const { error } = await supabase.from("kb_items").upsert(itemRows, { onConflict: "id" });
    if (error) throw new Error("kb_items upsert failed: " + error.message);
  }
  if (scenRows.length) {
    const { error } = await supabase.from("kb_scenarios").upsert(scenRows, { onConflict: "id" });
    if (error) throw new Error("kb_scenarios upsert failed: " + error.message);
  }
  const { error: metaErr } = await supabase
    .from("kb_sync_meta")
    .upsert({
      id: "default",
      version: 1,
      bot_name: raw.bot?.name || "KTV Quốc Thịnh",
      bot_brand: raw.bot?.brand || "Bảo Hành One",
      last_change_summary: `Đã đồng bộ ${itemRows.length} tài liệu & Q&A, ${scenRows.length} tình huống Bảo Hành One`,
      changed_branch: "",
      updated_by: "system-migration",
      updated_at: new Date().toISOString(),
    });
  if (metaErr) throw new Error("kb_sync_meta upsert failed: " + metaErr.message);
  console.log(`[Migrate KB] Migrated ${itemRows.length} items (docs+QAs) and ${scenRows.length} scenarios to Supabase.`);
}

run().catch((err) => {
  console.error("[Migrate KB] Failed:", err);
  process.exit(1);
});
