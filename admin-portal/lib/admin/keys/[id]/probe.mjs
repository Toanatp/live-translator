import {
  CHANNELS,
  decryptApiKey,
  formatKeyPublic,
  normalizeModelStates,
  probeGeminiKey,
} from "../../../_lib/key-pool.mjs";
import { extractBearer, verifyAdminToken } from "../../../_lib/supabase.mjs";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ detail: "Method not allowed" });
  }
  const check = await verifyAdminToken(extractBearer(req));
  if (!check.ok) {
    return res.status(check.status || 401).json({ code: check.code, detail: check.detail });
  }
  const { supabaseAdmin } = check;
  const id = String(req.query?.id || "").trim();

  try {
    const query =
      id === "all"
        ? supabaseAdmin.from("gemini_api_keys").select("*").order("priority", { ascending: true })
        : supabaseAdmin.from("gemini_api_keys").select("*").eq("id", id).limit(1);
    const { data: rows, error } = await query;
    if (error) return res.status(500).json({ detail: error.message });
    if (!rows || !rows.length) return res.status(404).json({ detail: "Không tìm thấy API Key." });

    const results = [];
    for (const row of rows) {
      const rawKey = decryptApiKey(row.key_encrypted);
      const probe = await probeGeminiKey(rawKey);
      const prevStates = normalizeModelStates(row.model_states);
      const nextStates = normalizeModelStates(probe.modelStates || prevStates);
      for (const ch of CHANNELS) {
        nextStates[ch].requestsToday = prevStates[ch].requestsToday || 0;
      }

      const patch = {
        status: probe.status || (probe.ok ? "healthy" : "error"),
        cooldown_until: probe.cooldownUntil || null,
        last_error: probe.ok ? "" : probe.detail || "",
        last_checked_at: probe.checkedAt || new Date().toISOString(),
        model_states: nextStates,
        updated_at: new Date().toISOString(),
      };
      const { data: updated } = await supabaseAdmin
        .from("gemini_api_keys")
        .update(patch)
        .eq("id", row.id)
        .select("*")
        .single();
      results.push({
        key: formatKeyPublic(updated || { ...row, ...patch }),
        probe,
      });
    }

    return res.status(200).json({
      ok: true,
      results,
      message:
        id === "all"
          ? `Đã kiểm tra xong ${results.length} API Key.`
          : results[0]?.probe?.detail || "Đã hoàn tất kiểm tra.",
    });
  } catch (err) {
    return res.status(500).json({ detail: err.message || "Lỗi khi kiểm tra API Key." });
  }
}
