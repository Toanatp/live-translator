import {
  encryptApiKey,
  formatKeyPublic,
  getPoolSettings,
  hashApiKey,
  maskApiKey,
  normalizeModelStates,
  probeGeminiKey,
  reconcileKeyRow,
} from "../../_lib/key-pool.mjs";
import { extractBearer, readJsonBody, verifyAdminToken } from "../../_lib/supabase.mjs";

export default async function handler(req, res) {
  const check = await verifyAdminToken(extractBearer(req));
  if (!check.ok) {
    return res.status(check.status || 401).json({ code: check.code, detail: check.detail });
  }
  const { supabaseAdmin, profile: me } = check;

  if (req.method === "GET") {
    try {
      const [{ data: rows, error }, settings] = await Promise.all([
        supabaseAdmin
          .from("gemini_api_keys")
          .select("*")
          .order("priority", { ascending: true })
          .order("created_at", { ascending: true }),
        getPoolSettings(supabaseAdmin),
      ]);
      if (error) return res.status(500).json({ detail: error.message });

      const reconciled = [];
      for (const raw of rows || []) {
        const rec = reconcileKeyRow(raw);
        if (rec.changed) {
          await supabaseAdmin.from("gemini_api_keys").update(rec.patch).eq("id", raw.id);
        }
        reconciled.push(formatKeyPublic(rec.row));
      }

      const stats = {
        total: reconciled.length,
        healthy: reconciled.filter((k) => k.isEnabled && k.status === "healthy").length,
        cooldown: reconciled.filter(
          (k) => k.isEnabled && (k.status === "cooldown" || k.status === "exhausted_daily")
        ).length,
        error: reconciled.filter((k) => k.status === "error" || !k.isEnabled).length,
        requestsToday: reconciled.reduce((s, k) => s + (k.requestsToday || 0), 0),
        tokensToday: reconciled.reduce((s, k) => s + (k.tokensToday || 0), 0),
      };

      return res.status(200).json({ keys: reconciled, stats, settings });
    } catch (err) {
      return res.status(500).json({ detail: err.message || "Không thể tải kho API Key." });
    }
  }

  if (req.method === "POST") {
    try {
      const body = await readJsonBody(req);

      // Bulk import mode: { items: [{ label, apiKey, tier, priority, notes }], probe }
      if (Array.isArray(body.items)) {
        const rawItems = body.items.slice(0, 50);
        if (!rawItems.length) {
          return res.status(422).json({ detail: "Danh sách API Key đang trống." });
        }
        const shouldProbe = body.probe !== false;
        const defaultTier = body.tier === "free" ? "free" : "paid";
        const defaultNotes = String(body.notes || "").trim();
        const basePriority = Math.max(1, Math.min(999, Number(body.startPriority || 10)));
        const labelPrefix = String(body.labelPrefix || "Key Dự phòng").trim() || "Key Dự phòng";

        const { data: existingRows } = await supabaseAdmin
          .from("gemini_api_keys")
          .select("key_hash, label");
        const existingHashes = new Set((existingRows || []).map((r) => r.key_hash));
        const seenBatchHashes = new Set();

        const validEntries = [];
        const skippedDuplicates = [];
        const invalid = [];

        rawItems.forEach((it, idx) => {
          const rawKey = String(it?.apiKey || "").trim();
          const label = String(it?.label || "").trim() || `${labelPrefix} #${idx + 1}`;
          if (!rawKey || rawKey.length < 20) {
            invalid.push({ index: idx + 1, label, reason: "Key quá ngắn hoặc không hợp lệ" });
            return;
          }
          const keyHash = hashApiKey(rawKey);
          if (existingHashes.has(keyHash) || seenBatchHashes.has(keyHash)) {
            skippedDuplicates.push({ index: idx + 1, label, keyMasked: maskApiKey(rawKey) });
            return;
          }
          seenBatchHashes.add(keyHash);
          validEntries.push({
            label,
            rawKey,
            keyHash,
            priority: Math.max(1, Math.min(999, Number(it?.priority || basePriority + idx))),
            tier: it?.tier === "free" ? "free" : it?.tier === "paid" ? "paid" : defaultTier,
            notes: String(it?.notes || defaultNotes).trim(),
          });
        });

        // Probe in small parallel batches of 5 to keep total latency fast
        const probed = [];
        for (let i = 0; i < validEntries.length; i += 5) {
          const slice = validEntries.slice(i, i + 5);
          const batchRes = await Promise.all(
            slice.map(async (entry) => {
              let probeResult = null;
              let status = "healthy";
              let cooldownUntil = null;
              let lastError = "";
              let lastCheckedAt = null;
              let modelStates = normalizeModelStates({});
              if (shouldProbe) {
                probeResult = await probeGeminiKey(entry.rawKey);
                status = probeResult.status || (probeResult.ok ? "healthy" : "error");
                cooldownUntil = probeResult.cooldownUntil || null;
                lastError = probeResult.ok ? "" : probeResult.detail || "";
                lastCheckedAt = probeResult.checkedAt || new Date().toISOString();
                if (probeResult.modelStates) modelStates = normalizeModelStates(probeResult.modelStates);
              }
              return {
                row: {
                  label: entry.label,
                  key_encrypted: encryptApiKey(entry.rawKey),
                  key_masked: maskApiKey(entry.rawKey),
                  key_hash: entry.keyHash,
                  priority: entry.priority,
                  tier: entry.tier,
                  is_enabled: true,
                  status,
                  cooldown_until: cooldownUntil,
                  last_error: lastError,
                  last_checked_at: lastCheckedAt,
                  model_states: modelStates,
                  notes: entry.notes,
                  created_by: me?.email || "",
                },
                probeOk: probeResult ? probeResult.ok : true,
              };
            })
          );
          probed.push(...batchRes);
        }

        let added = [];
        if (probed.length) {
          const { data: insertedRows, error: bulkErr } = await supabaseAdmin
            .from("gemini_api_keys")
            .insert(probed.map((p) => p.row))
            .select("*");
          if (bulkErr) return res.status(500).json({ detail: bulkErr.message });
          added = (insertedRows || []).map((r) => formatKeyPublic(r));
        }

        const healthyAdded = added.filter((k) => k.status === "healthy").length;
        const parts = [`Đã thêm ${added.length} API Key`];
        if (shouldProbe && added.length) parts.push(`(${healthyAdded} sẵn sàng)`);
        if (skippedDuplicates.length) parts.push(`bỏ qua ${skippedDuplicates.length} trùng`);
        if (invalid.length) parts.push(`${invalid.length} dòng không hợp lệ`);

        return res.status(201).json({
          ok: true,
          added,
          skippedDuplicates,
          invalid,
          message: parts.join(" · "),
        });
      }

      const label = String(body.label || "").trim();
      const rawKey = String(body.apiKey || "").trim();
      const priority = Math.max(1, Math.min(999, Number(body.priority || 10)));
      const tier = body.tier === "free" ? "free" : "paid";
      const isEnabled = body.isEnabled !== false;
      const notes = String(body.notes || "").trim();
      const shouldProbe = body.probe !== false;

      if (!label) return res.status(422).json({ detail: "Vui lòng nhập tên gợi nhớ cho API Key." });
      if (!rawKey || rawKey.length < 20) {
        return res.status(422).json({ detail: "API Key không hợp lệ (quá ngắn)." });
      }

      const keyHash = hashApiKey(rawKey);
      const { data: dup } = await supabaseAdmin
        .from("gemini_api_keys")
        .select("id, label")
        .eq("key_hash", keyHash)
        .limit(1);
      if (dup && dup[0]) {
        return res.status(409).json({
          detail: `API Key này đã tồn tại trong kho với tên "${dup[0].label}".`,
        });
      }

      let probeResult = null;
      let status = "healthy";
      let cooldownUntil = null;
      let lastError = "";
      let lastCheckedAt = null;
      let modelStates = normalizeModelStates({});

      if (shouldProbe) {
        probeResult = await probeGeminiKey(rawKey);
        status = probeResult.status || (probeResult.ok ? "healthy" : "error");
        cooldownUntil = probeResult.cooldownUntil || null;
        lastError = probeResult.ok ? "" : probeResult.detail || "";
        lastCheckedAt = probeResult.checkedAt || new Date().toISOString();
        if (probeResult.modelStates) {
          modelStates = normalizeModelStates(probeResult.modelStates);
        }
      }

      const { data: inserted, error } = await supabaseAdmin
        .from("gemini_api_keys")
        .insert({
          label,
          key_encrypted: encryptApiKey(rawKey),
          key_masked: maskApiKey(rawKey),
          key_hash: keyHash,
          priority,
          tier,
          is_enabled: isEnabled,
          status,
          cooldown_until: cooldownUntil,
          last_error: lastError,
          last_checked_at: lastCheckedAt,
          model_states: modelStates,
          notes,
          created_by: me?.email || "",
        })
        .select("*")
        .single();

      if (error) return res.status(500).json({ detail: error.message });

      return res.status(201).json({
        ok: true,
        key: formatKeyPublic(inserted),
        probe: probeResult,
        message: probeResult?.ok
          ? `Đã thêm và xác thực "${label}" thành công.`
          : `Đã lưu "${label}" (${probeResult?.detail || "chưa kiểm tra"}).`,
      });
    } catch (err) {
      return res.status(500).json({ detail: err.message || "Không thể thêm API Key." });
    }
  }

  return res.status(405).json({ detail: "Method not allowed" });
}
