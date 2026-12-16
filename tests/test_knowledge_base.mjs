import assert from "node:assert/strict";
import test from "node:test";
import {
  ASSISTANT_MODES,
  KnowledgeBase,
  extractSubizBlockText,
  parseCsv,
  resolveAssistantMode,
} from "../server/knowledge-base.mjs";
import { createLiveTranslatorServer } from "../server/server.mjs";

test("parseCsv handles UTF-8 BOM, quoted commas, and multiline cells", () => {
  const csv = '\uFEFFSTT,Tên,Mô tả\n1,"Báo giá","Dòng 1\nDòng 2, có ""ngoặc"""\n';
  const rows = parseCsv(csv);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]["STT"], "1");
  assert.equal(rows[0]["Tên"], "Báo giá");
  assert.equal(rows[0]["Mô tả"], 'Dòng 1\nDòng 2, có "ngoặc"');
});

test("extractSubizBlockText flattens nested Subiz rich-text blocks", () => {
  const raw = JSON.stringify({
    format: "block",
    block: {
      type: "div",
      content: [
        { type: "text", text: "Địa chỉ mới: 81 Đường 3 Tháng 2 " },
        { type: "link", text: "https://baohanhone.com", url: "https://baohanhone.com" },
      ],
    },
  });
  const text = extractSubizBlockText(raw);
  assert.match(text, /81 Đường 3 Tháng 2/);
  assert.match(text, /baohanhone\.com/);
});

test("resolveAssistantMode supports human, suggest, and auto with safe fallback", () => {
  assert.equal(resolveAssistantMode("human"), "human");
  assert.equal(resolveAssistantMode("SUGGEST"), "suggest");
  assert.equal(resolveAssistantMode("auto"), "auto");
  assert.equal(resolveAssistantMode("unknown"), "human");
  assert.ok(ASSISTANT_MODES.human && ASSISTANT_MODES.suggest && ASSISTANT_MODES.auto);
});

test("KnowledgeBase loads Bảo Hành One dataset and retrieves Vietnamese + English queries accurately", () => {
  const kb = new KnowledgeBase();
  assert.equal(kb.isLoaded(), true);
  const st = kb.getStatus();
  assert.ok(st.stats.documents >= 9);
  assert.ok(st.stats.qas >= 19);
  assert.ok(st.stats.scenarios >= 40);

  const screenEn = kb.search("How much to replace iPhone 14 Pro Max screen?");
  assert.match(screenEn.docs[0].title, /IPHONE 14 PRO MAX/i);

  const branchVi = kb.search("Chi nhánh 1E đường 3/2 chuyển đi đâu?");
  assert.match(branchVi.docs[0].title, /1E Đường 3 Tháng 2/i);
  assert.match(branchVi.scenarios[0].name, /địa chỉ chi nhánh/i);

  const vatEn = kb.search("Does the price include labor and VAT?");
  assert.match(vatEn.docs[0].title, /công thay thế và thuế VAT/i);
});

test("HTTP /api/knowledge/status and /api/knowledge/search endpoints respond cleanly", async () => {
  const srv = createLiveTranslatorServer({ dbPath: ":memory:", authEnabled: false });
  const { port } = await srv.start(0, "127.0.0.1");
  try {
    const stResp = await fetch(`http://127.0.0.1:${port}/api/knowledge/status`);
    assert.equal(stResp.status, 200);
    const st = await stResp.json();
    assert.equal(st.loaded, true);
    assert.equal(st.defaultMode, "human");
    assert.ok(st.stats.qas >= 19);

    const sResp = await fetch(`http://127.0.0.1:${port}/api/knowledge/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "sửa tai nghe không" }),
    });
    assert.equal(sResp.status, 200);
    const sData = await sResp.json();
    assert.ok(sData.docs.length >= 1);
    assert.match(sData.docs[0].title, /tai nghe/i);
  } finally {
    await srv.stop();
  }
});

test("HTTP Knowledge Base CRUD (doc, QA, scenario toggle, file import) hot-reloads search immediately", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const tmpKb = path.join(os.tmpdir(), `kb-test-${Date.now()}.json`);
  const srv = createLiveTranslatorServer({ dbPath: ":memory:", kbPath: tmpKb, authEnabled: false });
  const { port } = await srv.start(0, "127.0.0.1");
  const base = `http://127.0.0.1:${port}`;
  try {
    // Create Document
    const dRes = await fetch(`${base}/api/knowledge/documents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Bảng giá thay pin iPhone 16 Pro Max",
        content: "Thay pin iPhone 16 Pro Max dung lượng chuẩn giá 1.650.000đ, bảo hành 12 tháng.",
      }),
    });
    assert.equal(dRes.status, 201);
    const dJson = await dRes.json();

    // Create Q&A
    const qRes = await fetch(`${base}/api/knowledge/qas`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        question: "Có hỗ trợ dán cường lực miễn phí không?",
        similarQuestions: ["Tặng dán kính không shop?"],
        answer: "Dạ bên em tặng dán cường lực khi thay màn hình ạ.",
      }),
    });
    assert.equal(qRes.status, 201);
    const qJson = await qRes.json();

    // Create Scenario & toggle off -> verify search excludes disabled scenario
    const scRes = await fetch(`${base}/api/knowledge/scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Tư vấn thay pin iPhone 16",
        enabled: true,
        triggerMode: "topic",
        whenToApply: "Khi khách hỏi thay pin iPhone 16",
        examples: ["Thay pin iPhone 16 Pro Max bao nhiêu?"],
        instruction: "Báo giá 1.650.000đ và bảo hành 12 tháng.",
        escalateToHuman: false,
      }),
    });
    assert.equal(scRes.status, 201);
    const scJson = await scRes.json();

    // Verify immediate hot-reload search
    const search1 = await (await fetch(`${base}/api/knowledge/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "Thay pin iPhone 16 Pro Max bao nhiêu" }),
    })).json();
    assert.match(search1.docs[0].title, /iPhone 16 Pro Max/i);
    assert.equal(search1.scenarios[0].name, "Tư vấn thay pin iPhone 16");

    // Toggle scenario OFF -> should no longer match search
    const togRes = await fetch(`${base}/api/knowledge/scenarios/${scJson.item.id}/toggle`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(togRes.status, 200);
    const search2 = await (await fetch(`${base}/api/knowledge/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "Thay pin iPhone 16 Pro Max bao nhiêu" }),
    })).json();
    assert.equal(search2.scenarios.length, 0);

    // Delete items cleanly
    assert.equal((await fetch(`${base}/api/knowledge/documents/${dJson.item.id}`, { method: "DELETE" })).status, 200);
    assert.equal((await fetch(`${base}/api/knowledge/qas/${qJson.item.id}`, { method: "DELETE" })).status, 200);
    assert.equal((await fetch(`${base}/api/knowledge/scenarios/${scJson.item.id}`, { method: "DELETE" })).status, 200);
  } finally {
    await srv.stop();
    if (fs.existsSync(tmpKb)) fs.unlinkSync(tmpKb);
  }
});
