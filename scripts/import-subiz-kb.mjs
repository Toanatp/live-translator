/**
 * Import Subiz training export (tinh_huong.csv, tai_lieu.csv, doan_huan_luyen.csv,
 * subiz_training.json) into normalized Live Translator Knowledge Base JSON + clean Markdown.
 *
 * Usage:
 *   node scripts/import-subiz-kb.mjs "d:\Tool_All\Baohanhone\Subiz\Exporter\training_exports\2026-12-15_215121_286830_live"
 */

import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_KB_DIR,
  DEFAULT_KB_JSON,
  KnowledgeBase,
  exportCleanMarkdown,
  importSubizExportDir,
} from "../server/knowledge-base.mjs";

const DEFAULT_SRC_DIR =
  "d:\\Tool_All\\Baohanhone\\Subiz\\Exporter\\training_exports\\2026-12-15_215121_286830_live";

const srcDir = process.argv[2] || DEFAULT_SRC_DIR;
const kbData = importSubizExportDir(srcDir);

fs.mkdirSync(DEFAULT_KB_DIR, { recursive: true });
fs.writeFileSync(DEFAULT_KB_JSON, JSON.stringify(kbData, null, 2), "utf8");
const mdPaths = exportCleanMarkdown(kbData, DEFAULT_KB_DIR);

console.log("Imported Subiz KB successfully!");
console.log("  JSON :", DEFAULT_KB_JSON);
console.log("  Docs :", mdPaths.docPath);
console.log("  Scens:", mdPaths.scenPath);
console.log("  Stats:", JSON.stringify(kbData.stats));

// Quick smoke verification on Vietnamese + English queries
const kb = new KnowledgeBase(DEFAULT_KB_JSON);
const sampleQueries = [
  "Thay màn hình iPhone 14 Pro Max bao nhiêu tiền?",
  "How much is an iPhone 14 Pro Max screen replacement?",
  "Đến 1E đường 3 tháng 2 không thấy cửa hàng",
  "Does the listed price include labor and VAT?",
  "Thay pin có bị mất chống nước không?",
  "Do you repair headphones?",
  "How much to replace Samsung Galaxy S23 battery?",
  "Có nhận bypass iCloud không?",
];

console.log("\n=== Search Smoke Tests ===");
for (const q of sampleQueries) {
  const res = kb.search(q, { topDocs: 2, topScenarios: 1 });
  const topDoc = res.docs[0] ? `${res.docs[0].title} (score=${res.docs[0].score})` : "NONE";
  const topScen = res.scenarios[0] ? `${res.scenarios[0].name} (score=${res.scenarios[0].score})` : "NONE";
  console.log(`Q: ${q}`);
  console.log(`   Doc : ${topDoc}`);
  console.log(`   Scen: ${topScen}`);
}
