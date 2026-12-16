import {
  CHANNELS,
  decryptApiKey,
  getPoolSettings,
  normalizeModelStates,
  reconcileKeyRow,
  selectBestKey,
} from "../_lib/key-pool.mjs";
import { extractBearer, readJsonBody, verifyAnyActiveUser } from "../_lib/supabase.mjs";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ detail: "Method not allowed" });
  }
  const auth = await verifyAnyActiveUser(extractBearer(req));
  if (!auth.ok) {
    return res.status(auth.status || 401).json({ code: auth.code, detail: auth.detail });
  }
  const { supabaseAdmin } = auth;

  try {
    const body = await readJsonBody(req);
    const channel = CHANNELS.includes(String(body.channel || "").toLowerCase())
      ? String(body.channel).toLowerCase()
      : "live";
    const excludeKeyIds = Array.isArray(body.excludeKeyIds) ? body.excludeKeyIds : [];

    const [{ data: rows, error }, settings] = await Promise.all([
      supabaseAdmin.from("gemini_api_keys").select("*"),
      getPoolSettings(supabaseAdmin),
    ]);
    if (error) return res.status(500).json({ detail: error.message });

    const reconciledRows = [];
    for (const raw of rows || []) {
      const rec = reconcileKeyRow(raw);
      if (rec.changed) {
        await supabaseAdmin.from("gemini_api_keys").update(rec.patch).eq("id", raw.id);
      }
      reconciledRows.push(rec.row);
    }

    const { selected, healthyCount } = selectBestKey(
      reconciledRows,
      channel,
      settings.allocationStrategy,
      excludeKeyIds
    );
    if (!selected) {
      return res.status(503).json({
        ok: false,
        code: "NO_HEALTHY_KEY",
        detail: "Tất cả API Key trong kho hiện đang hết quota hoặc tạm nghỉ. Vui lòng thêm key mới trên trang Quản trị.",
      });
    }

    const states = normalizeModelStates(selected.model_states);
    states[channel].requestsToday = Number(states[channel].requestsToday || 0) + 1;

    await supabaseAdmin
      .from("gemini_api_keys")
      .update({
        last_used_at: new Date().toISOString(),
        requests_today: Number(selected.requests_today || 0) + 1,
        model_states: states,
      })
      .eq("id", selected.id);

    const apiKey = decryptApiKey(selected.key_encrypted);
    return res.status(200).json({
      ok: true,
      keyId: selected.id,
      label: selected.label,
      apiKey,
      channel,
      healthyCount,
      strategy: settings.allocationStrategy,
    });
  } catch (err) {
    console.error("[Key Lease]", err);
    return res.status(500).json({ detail: err.message || "Không thể cấp phát API Key." });
  }
}
