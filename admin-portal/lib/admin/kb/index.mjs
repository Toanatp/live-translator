import {
  bumpKbVersion,
  formatAdminItem,
  formatAdminScenario,
  makeKbId,
  searchKbQuick,
} from "../../_lib/kb.mjs";
import {
  decryptApiKey,
  getPoolSettings,
  reconcileKeyRow,
  selectBestKey,
} from "../../_lib/key-pool.mjs";
import { extractBearer, readJsonBody, verifyAdminToken } from "../../_lib/supabase.mjs";

const TEXT_MODELS = [
  "gemini-3.1-flash-lite",
  "gemini-3.1-flash-lite-preview",
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
  "gemini-3-flash-preview",
];

function parseSimpleCsv(raw) {
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;
  const text = String(raw || "").replace(/^\uFEFF/, "");
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      if (row.some((c) => c.trim())) rows.push(row);
      row = [];
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  if (row.some((c) => c.trim())) rows.push(row);
  return rows;
}

export default async function handler(req, res, subPath) {
  const check = await verifyAdminToken(extractBearer(req));
  if (!check.ok) {
    return res.status(check.status || 401).json({ code: check.code, detail: check.detail });
  }
  const { supabaseAdmin, profile: me } = check;
  const actor = me?.email || "admin";

  // 1. GET /api/admin/kb -> list all items, scenarios, branches, sync meta, stats
  if (subPath === "" && req.method === "GET") {
    try {
      const [itemsRes, scensRes, metaRes, usersRes] = await Promise.all([
        supabaseAdmin.from("kb_items").select("*").order("updated_at", { ascending: false }),
        supabaseAdmin.from("kb_scenarios").select("*").order("trigger_mode", { ascending: true }).order("updated_at", { ascending: false }),
        supabaseAdmin.from("kb_sync_meta").select("*").eq("id", "default").limit(1),
        supabaseAdmin.from("app_users").select("branch"),
      ]);
      if (itemsRes.error) return res.status(500).json({ detail: itemsRes.error.message });
      if (scensRes.error) return res.status(500).json({ detail: scensRes.error.message });

      const items = (itemsRes.data || []).map(formatAdminItem);
      const scenarios = (scensRes.data || []).map(formatAdminScenario);
      const meta = metaRes.data && metaRes.data[0] ? metaRes.data[0] : { version: 1 };

      const branchSet = new Set();
      for (const r of usersRes.data || []) if (r.branch) branchSet.add(r.branch);
      for (const i of items) if (i.branch) branchSet.add(i.branch);
      for (const s of scenarios) if (s.branch) branchSet.add(s.branch);

      const docs = items.filter((i) => i.kind === "document");
      const qas = items.filter((i) => i.kind === "qa");
      return res.status(200).json({
        items,
        scenarios,
        branches: Array.from(branchSet).sort(),
        meta: {
          version: Number(meta.version || 1),
          botName: meta.bot_name || "KTV Quốc Thịnh",
          botBrand: meta.bot_brand || "Bảo Hành One",
          lastChangeSummary: meta.last_change_summary || "",
          updatedBy: meta.updated_by || "",
          updatedAt: meta.updated_at || null,
        },
        stats: {
          documents: docs.length,
          qas: qas.length,
          totalItems: items.length,
          scenarios: scenarios.length,
          enabledItems: items.filter((i) => i.enabled).length,
          enabledScenarios: scenarios.filter((s) => s.enabled).length,
        },
      });
    } catch (err) {
      return res.status(500).json({ detail: err.message || "Không thể tải kho kiến thức." });
    }
  }

  // 2. Documents CRUD (/documents, /documents/:id)
  if (subPath === "/documents" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const title = String(body.title || "").trim();
      const content = String(body.content || "").trim();
      const scope = body.scope === "branch" && String(body.branch || "").trim() ? "branch" : "global";
      const branch = scope === "branch" ? String(body.branch || "").trim() : "";
      if (!title || !content) return res.status(422).json({ detail: "Vui lòng nhập tiêu đề và nội dung tài liệu." });

      const id = makeKbId("doc", title);
      const { data, error } = await supabaseAdmin
        .from("kb_items")
        .insert({
          id,
          kind: "document",
          title,
          content,
          source_file: String(body.sourceFile || "").trim(),
          scope,
          branch,
          enabled: body.enabled !== false,
          updated_by: actor,
          updated_at: new Date().toISOString(),
        })
        .select("*")
        .single();
      if (error) return res.status(500).json({ detail: error.message });

      const meta = await bumpKbVersion(supabaseAdmin, `Thêm tài liệu: ${title}`, { branch, updatedBy: actor });
      return res.status(201).json({ ok: true, item: formatAdminItem(data), version: meta.version });
    } catch (err) {
      return res.status(500).json({ detail: err.message });
    }
  }

  const mDoc = subPath.match(/^\/documents\/([^/]+)$/);
  if (mDoc) {
    const id = decodeURIComponent(mDoc[1]);
    if (req.method === "PUT" || req.method === "PATCH") {
      try {
        const body = await readJsonBody(req);
        const patch = { updated_by: actor, updated_at: new Date().toISOString() };
        if (body.title !== undefined) patch.title = String(body.title || "").trim();
        if (body.content !== undefined) patch.content = String(body.content || "").trim();
        if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
        if (body.scope !== undefined) {
          patch.scope = body.scope === "branch" && String(body.branch || "").trim() ? "branch" : "global";
          patch.branch = patch.scope === "branch" ? String(body.branch || "").trim() : "";
        }
        const { data, error } = await supabaseAdmin.from("kb_items").update(patch).eq("id", id).select("*").single();
        if (error) return res.status(404).json({ detail: error.message });
        const meta = await bumpKbVersion(supabaseAdmin, `Cập nhật tài liệu: ${data.title}`, { branch: data.branch, updatedBy: actor });
        return res.status(200).json({ ok: true, item: formatAdminItem(data), version: meta.version });
      } catch (err) {
        return res.status(500).json({ detail: err.message });
      }
    }
    if (req.method === "DELETE") {
      try {
        const { data } = await supabaseAdmin.from("kb_items").select("title, branch").eq("id", id).limit(1);
        const { error } = await supabaseAdmin.from("kb_items").delete().eq("id", id);
        if (error) return res.status(500).json({ detail: error.message });
        const meta = await bumpKbVersion(supabaseAdmin, `Xóa tài liệu: ${data?.[0]?.title || id}`, { branch: data?.[0]?.branch || "", updatedBy: actor });
        return res.status(200).json({ ok: true, deleted: true, version: meta.version });
      } catch (err) {
        return res.status(500).json({ detail: err.message });
      }
    }
  }

  // 3. Q&As CRUD (/qas, /qas/:id)
  if (subPath === "/qas" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const question = String(body.question || "").trim();
      const answer = String(body.answer || "").trim();
      const similar = Array.isArray(body.similarQuestions)
        ? body.similarQuestions.map((s) => String(s || "").trim()).filter(Boolean)
        : [];
      const scope = body.scope === "branch" && String(body.branch || "").trim() ? "branch" : "global";
      const branch = scope === "branch" ? String(body.branch || "").trim() : "";
      if (!question || !answer) return res.status(422).json({ detail: "Vui lòng nhập câu hỏi và câu trả lời." });

      const id = makeKbId("qa", question);
      const { data, error } = await supabaseAdmin
        .from("kb_items")
        .insert({
          id,
          kind: "qa",
          title: question,
          question,
          similar_questions: similar,
          answer,
          scope,
          branch,
          enabled: body.enabled !== false,
          updated_by: actor,
          updated_at: new Date().toISOString(),
        })
        .select("*")
        .single();
      if (error) return res.status(500).json({ detail: error.message });
      const meta = await bumpKbVersion(supabaseAdmin, `Thêm Hỏi-Đáp: ${question}`, { branch, updatedBy: actor });
      return res.status(201).json({ ok: true, item: formatAdminItem(data), version: meta.version });
    } catch (err) {
      return res.status(500).json({ detail: err.message });
    }
  }

  const mQa = subPath.match(/^\/qas\/([^/]+)$/);
  if (mQa) {
    const id = decodeURIComponent(mQa[1]);
    if (req.method === "PUT" || req.method === "PATCH") {
      try {
        const body = await readJsonBody(req);
        const patch = { updated_by: actor, updated_at: new Date().toISOString() };
        if (body.question !== undefined) {
          patch.question = String(body.question || "").trim();
          patch.title = patch.question;
        }
        if (body.answer !== undefined) patch.answer = String(body.answer || "").trim();
        if (body.similarQuestions !== undefined) {
          patch.similar_questions = Array.isArray(body.similarQuestions)
            ? body.similarQuestions.map((s) => String(s || "").trim()).filter(Boolean)
            : [];
        }
        if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
        if (body.scope !== undefined) {
          patch.scope = body.scope === "branch" && String(body.branch || "").trim() ? "branch" : "global";
          patch.branch = patch.scope === "branch" ? String(body.branch || "").trim() : "";
        }
        const { data, error } = await supabaseAdmin.from("kb_items").update(patch).eq("id", id).select("*").single();
        if (error) return res.status(404).json({ detail: error.message });
        const meta = await bumpKbVersion(supabaseAdmin, `Cập nhật Hỏi-Đáp: ${data.question || data.title}`, { branch: data.branch, updatedBy: actor });
        return res.status(200).json({ ok: true, item: formatAdminItem(data), version: meta.version });
      } catch (err) {
        return res.status(500).json({ detail: err.message });
      }
    }
    if (req.method === "DELETE") {
      try {
        const { data } = await supabaseAdmin.from("kb_items").select("title, branch").eq("id", id).limit(1);
        const { error } = await supabaseAdmin.from("kb_items").delete().eq("id", id);
        if (error) return res.status(500).json({ detail: error.message });
        const meta = await bumpKbVersion(supabaseAdmin, `Xóa Hỏi-Đáp: ${data?.[0]?.title || id}`, { branch: data?.[0]?.branch || "", updatedBy: actor });
        return res.status(200).json({ ok: true, deleted: true, version: meta.version });
      } catch (err) {
        return res.status(500).json({ detail: err.message });
      }
    }
  }

  // 4. Scenarios CRUD (/scenarios, /scenarios/:id)
  if (subPath === "/scenarios" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const name = String(body.name || "").trim();
      const instruction = String(body.instruction || "").trim();
      if (!name || !instruction) return res.status(422).json({ detail: "Vui lòng nhập tên tình huống và chỉ dẫn cho Bot." });
      const triggerMode = body.triggerMode === "always" ? "always" : "topic";
      const scope = body.scope === "branch" && String(body.branch || "").trim() ? "branch" : "global";
      const branch = scope === "branch" ? String(body.branch || "").trim() : "";
      const examples = Array.isArray(body.examples)
        ? body.examples.map((e) => String(e || "").trim()).filter(Boolean)
        : [];
      const id = makeKbId("scen", name);
      const { data, error } = await supabaseAdmin
        .from("kb_scenarios")
        .insert({
          id,
          name,
          trigger_mode: triggerMode,
          when_to_apply: String(body.whenToApply || "").trim(),
          instruction,
          examples,
          escalate_to_human: Boolean(body.escalateToHuman),
          scope,
          branch,
          enabled: body.enabled !== false,
          updated_by: actor,
          updated_at: new Date().toISOString(),
        })
        .select("*")
        .single();
      if (error) return res.status(500).json({ detail: error.message });
      const meta = await bumpKbVersion(supabaseAdmin, `Thêm tình huống: ${name}`, { branch, updatedBy: actor });
      return res.status(201).json({ ok: true, scenario: formatAdminScenario(data), version: meta.version });
    } catch (err) {
      return res.status(500).json({ detail: err.message });
    }
  }

  const mScen = subPath.match(/^\/scenarios\/([^/]+)$/);
  if (mScen) {
    const id = decodeURIComponent(mScen[1]);
    if (req.method === "PUT" || req.method === "PATCH") {
      try {
        const body = await readJsonBody(req);
        const patch = { updated_by: actor, updated_at: new Date().toISOString() };
        if (body.name !== undefined) patch.name = String(body.name || "").trim();
        if (body.triggerMode !== undefined) patch.trigger_mode = body.triggerMode === "always" ? "always" : "topic";
        if (body.whenToApply !== undefined) patch.when_to_apply = String(body.whenToApply || "").trim();
        if (body.instruction !== undefined) patch.instruction = String(body.instruction || "").trim();
        if (body.examples !== undefined) {
          patch.examples = Array.isArray(body.examples)
            ? body.examples.map((e) => String(e || "").trim()).filter(Boolean)
            : [];
        }
        if (body.escalateToHuman !== undefined) patch.escalate_to_human = Boolean(body.escalateToHuman);
        if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
        if (body.scope !== undefined) {
          patch.scope = body.scope === "branch" && String(body.branch || "").trim() ? "branch" : "global";
          patch.branch = patch.scope === "branch" ? String(body.branch || "").trim() : "";
        }
        const { data, error } = await supabaseAdmin.from("kb_scenarios").update(patch).eq("id", id).select("*").single();
        if (error) return res.status(404).json({ detail: error.message });
        const meta = await bumpKbVersion(supabaseAdmin, `Cập nhật tình huống: ${data.name}`, { branch: data.branch, updatedBy: actor });
        return res.status(200).json({ ok: true, scenario: formatAdminScenario(data), version: meta.version });
      } catch (err) {
        return res.status(500).json({ detail: err.message });
      }
    }
    if (req.method === "DELETE") {
      try {
        const { data } = await supabaseAdmin.from("kb_scenarios").select("name, branch").eq("id", id).limit(1);
        const { error } = await supabaseAdmin.from("kb_scenarios").delete().eq("id", id);
        if (error) return res.status(500).json({ detail: error.message });
        const meta = await bumpKbVersion(supabaseAdmin, `Xóa tình huống: ${data?.[0]?.name || id}`, { branch: data?.[0]?.branch || "", updatedBy: actor });
        return res.status(200).json({ ok: true, deleted: true, version: meta.version });
      } catch (err) {
        return res.status(500).json({ detail: err.message });
      }
    }
  }

  // 5. Bulk Delete (/bulk-delete)
  if (subPath === "/bulk-delete" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.map((x) => String(x || "").trim()).filter(Boolean) : [];
      if (!ids.length) return res.status(422).json({ detail: "Chưa chọn mục nào để xóa." });
      const table = body.kind === "scenarios" ? "kb_scenarios" : "kb_items";
      const { error } = await supabaseAdmin.from(table).delete().in("id", ids);
      if (error) return res.status(500).json({ detail: error.message });
      const meta = await bumpKbVersion(
        supabaseAdmin,
        `Xóa ${ids.length} ${table === "kb_scenarios" ? "tình huống" : "tài liệu/Q&A"}`,
        { updatedBy: actor }
      );
      return res.status(200).json({ ok: true, deletedCount: ids.length, version: meta.version });
    } catch (err) {
      return res.status(500).json({ detail: err.message });
    }
  }

  // 6. Import File (/import-file) -> .txt, .md, .csv, .json
  if (subPath === "/import-file" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const filename = String(body.filename || "tai-lieu.txt").trim();
      const content = String(body.content || "").trim();
      const scope = body.scope === "branch" && String(body.branch || "").trim() ? "branch" : "global";
      const branch = scope === "branch" ? String(body.branch || "").trim() : "";
      if (!content) return res.status(422).json({ detail: "Nội dung file đang trống." });

      const ext = filename.split(".").pop().toLowerCase();
      const rowsToInsert = [];

      if (ext === "csv") {
        const csvRows = parseSimpleCsv(content);
        if (csvRows.length >= 2) {
          const header = csvRows[0].map((h) => h.trim().toLowerCase());
          const qIdx = header.findIndex((h) => h.includes("câu hỏi") || h.includes("question"));
          const aIdx = header.findIndex((h) => h.includes("trả lời") || h.includes("answer"));
          if (qIdx >= 0 && aIdx >= 0) {
            for (const r of csvRows.slice(1)) {
              const q = String(r[qIdx] || "").trim();
              const a = String(r[aIdx] || "").trim();
              if (!q || !a) continue;
              rowsToInsert.push({
                id: makeKbId("qa", q),
                kind: "qa",
                title: q,
                question: q,
                similar_questions: [],
                answer: a,
                content: "",
                source_file: filename,
                scope,
                branch,
                enabled: true,
                updated_by: actor,
                updated_at: new Date().toISOString(),
              });
            }
          }
        }
      }

      if (!rowsToInsert.length) {
        const title = String(body.title || "").trim() || filename.replace(/\.[^.]+$/, "");
        rowsToInsert.push({
          id: makeKbId("doc", title),
          kind: "document",
          title,
          question: "",
          similar_questions: [],
          answer: "",
          content,
          source_file: filename,
          scope,
          branch,
          enabled: true,
          updated_by: actor,
          updated_at: new Date().toISOString(),
        });
      }

      const { data, error } = await supabaseAdmin.from("kb_items").insert(rowsToInsert).select("*");
      if (error) return res.status(500).json({ detail: error.message });
      const meta = await bumpKbVersion(
        supabaseAdmin,
        `Nhập file "${filename}" (${rowsToInsert.length} mục)`,
        { branch, updatedBy: actor }
      );
      return res.status(201).json({
        ok: true,
        importedCount: (data || []).length,
        version: meta.version,
        message: `Đã nhập ${(data || []).length} mục từ "${filename}".`,
      });
    } catch (err) {
      return res.status(500).json({ detail: err.message });
    }
  }

  // 7. Live Flow Simulator (/test)
  if (subPath === "/test" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const query = String(body.query || "").trim();
      const branch = String(body.branch || "").trim();
      const guestLang = String(body.guestLang || "Vietnamese").trim();
      const history = Array.isArray(body.history) ? body.history.slice(-8) : [];
      if (!query) return res.status(422).json({ detail: "Vui lòng nhập câu hỏi để thử nghiệm." });

      const [itemsRes, scensRes, keysRes, settings] = await Promise.all([
        supabaseAdmin.from("kb_items").select("*").eq("enabled", true),
        supabaseAdmin.from("kb_scenarios").select("*").eq("enabled", true),
        supabaseAdmin.from("gemini_api_keys").select("*"),
        getPoolSettings(supabaseAdmin),
      ]);

      const scopedItems = (itemsRes.data || []).filter(
        (i) => i.scope === "global" || (branch && i.scope === "branch" && i.branch === branch)
      );
      const scopedScens = (scensRes.data || []).filter(
        (s) => s.scope === "global" || (branch && s.scope === "branch" && s.branch === branch)
      );

      const hits = searchKbQuick(scopedItems, scopedScens, query, { topDocs: 4, topScenarios: 2 });
      const globalRules = scopedScens
        .filter((s) => s.trigger_mode === "always")
        .map((s) => `[${s.name}]\n${String(s.instruction || "").slice(0, 2200)}`)
        .join("\n\n");

      const docsCtx = hits.docs.length
        ? hits.docs.map((d, i) => `[Tài liệu ${i + 1}: ${d.title}]\n${d.content}`).join("\n\n")
        : "(Không có tài liệu khớp trực tiếp.)";
      const scensCtx = hits.scenarios.length
        ? hits.scenarios
            .map((s, i) => `[Tình huống ${i + 1}: ${s.name}]\nKhi áp dụng: ${s.whenToApply}\nChỉ dẫn: ${s.instruction}`)
            .join("\n\n")
        : "(Áp dụng quy tắc tư vấn chung.)";
      const histCtx = history.length
        ? history.map((h) => `${h.role === "bot" ? "Bot" : "Khách"}: ${String(h.text || "").slice(0, 260)}`).join("\n")
        : "(Bắt đầu hội thoại)";

      const reconciledKeys = (keysRes.data || []).map((r) => reconcileKeyRow(r).row);
      const { selected } = selectBestKey(reconciledKeys, "text", settings.allocationStrategy, []);
      if (!selected) {
        return res.status(503).json({
          detail: "Chưa có Gemini API Key sẵn sàng trong Kho API Key để chạy thử nghiệm.",
          sources: hits,
        });
      }
      const apiKey = decryptApiKey(selected.key_encrypted);

      const systemText =
        `${globalRules}\n\n` +
        "NHIỆM VỤ: Trả lời ngắn gọn, tự nhiên (2-4 câu) đúng tài liệu Bảo Hành One.\n" +
        `Trả về JSON duy nhất: {"replyVi":"câu trả lời tiếng Việt","replyGuest":"câu trả lời bằng ${guestLang}","matchedScenario":"tên tình huống chính"}`;
      const promptText =
        `Lịch sử:\n${histCtx}\n\nKhách hỏi: ${query}\n\n=== TÀI LIỆU ===\n${docsCtx}\n\n=== TÌNH HUỐNG ===\n${scensCtx}`;

      let replyVi = "";
      let replyGuest = "";
      let matchedScenario = hits.scenarios[0]?.name || "";
      let usedModel = "";
      let lastErr = "";

      for (const model of TEXT_MODELS) {
        try {
          const gResp = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                systemInstruction: { parts: [{ text: systemText }] },
                contents: [{ role: "user", parts: [{ text: promptText }] }],
                generationConfig: { maxOutputTokens: 700, temperature: 0.25 },
              }),
              signal: AbortSignal.timeout(15000),
            }
          );
          if (!gResp.ok) {
            const eb = await gResp.json().catch(() => ({}));
            lastErr = eb?.error?.message || `HTTP ${gResp.status}`;
            continue;
          }
          const gData = await gResp.json();
          const rawOut = gData?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
          const jm = rawOut.match(/\{[\s\S]*\}/);
          if (jm) {
            const p = JSON.parse(jm[0]);
            replyVi = String(p.replyVi || "").trim();
            replyGuest = String(p.replyGuest || replyVi).trim();
            if (p.matchedScenario) matchedScenario = String(p.matchedScenario).trim();
          } else {
            replyVi = rawOut.trim();
            replyGuest = replyVi;
          }
          usedModel = model;
          break;
        } catch (err) {
          lastErr = err.message || String(err);
        }
      }

      if (!replyVi) {
        return res.status(502).json({ detail: lastErr || "Không nhận được phản hồi từ Gemini.", sources: hits });
      }

      return res.status(200).json({
        ok: true,
        replyVi,
        replyGuest,
        matchedScenario,
        model: usedModel,
        keyLabel: selected.label,
        sources: {
          docs: hits.docs.map((d) => ({ title: d.title, kind: d.kind, scope: d.scope, branch: d.branch })),
          scenarios: hits.scenarios.map((s) => ({ name: s.name, scope: s.scope, branch: s.branch, escalateToHuman: s.escalateToHuman })),
        },
      });
    } catch (err) {
      return res.status(500).json({ detail: err.message || "Lỗi chạy thử nghiệm luồng." });
    }
  }

  return res.status(404).json({ detail: `Unknown Admin KB route: ${subPath}` });
}
