import { formatKeyPublic, getPoolSettings } from "../../_lib/key-pool.mjs";
import { extractBearer, readJsonBody, verifyAdminToken } from "../../_lib/supabase.mjs";

export default async function handler(req, res) {
  const check = await verifyAdminToken(extractBearer(req));
  if (!check.ok) {
    return res.status(check.status || 401).json({ code: check.code, detail: check.detail });
  }
  const { supabaseAdmin } = check;
  const id = String(req.query?.id || "").trim();
  if (!id) return res.status(400).json({ detail: "Thiếu ID." });

  // Special route: PATCH /api/admin/keys/settings updates global pool_settings
  if (id === "settings" && req.method === "PATCH") {
    try {
      const body = await readJsonBody(req);
      const patch = { updated_at: new Date().toISOString() };
      if (body.allocationStrategy === "failover" || body.allocationStrategy === "round_robin") {
        patch.allocation_strategy = body.allocationStrategy;
      }
      if (body.rpmCooldownSeconds !== undefined) {
        patch.rpm_cooldown_seconds = Math.max(15, Math.min(600, Number(body.rpmCooldownSeconds) || 90));
      }
      if (body.dailyResetHourVn !== undefined) {
        patch.daily_reset_hour_vn = Math.max(0, Math.min(23, Number(body.dailyResetHourVn) || 15));
      }
      const { error } = await supabaseAdmin.from("pool_settings").update(patch).eq("id", "default");
      if (error) return res.status(500).json({ detail: error.message });
      const settings = await getPoolSettings(supabaseAdmin);
      return res.status(200).json({ ok: true, settings });
    } catch (err) {
      return res.status(500).json({ detail: err.message || "Không thể lưu cấu hình pool." });
    }
  }

  if (req.method === "PATCH") {
    try {
      const body = await readJsonBody(req);
      const patch = { updated_at: new Date().toISOString() };
      if (body.label !== undefined) patch.label = String(body.label || "").trim();
      if (body.priority !== undefined) patch.priority = Math.max(1, Math.min(999, Number(body.priority) || 10));
      if (body.tier === "paid" || body.tier === "free") patch.tier = body.tier;
      if (body.isEnabled !== undefined) patch.is_enabled = Boolean(body.isEnabled);
      if (body.notes !== undefined) patch.notes = String(body.notes || "").trim();
      if (body.resetCooldown === true) {
        patch.status = "healthy";
        patch.cooldown_until = null;
        patch.last_error = "";
        patch.model_states = {
          live: { status: "healthy", cooldownUntil: null, lastError: "", requestsToday: 0 },
          text: { status: "healthy", cooldownUntil: null, lastError: "", requestsToday: 0 },
          tts: { status: "healthy", cooldownUntil: null, lastError: "", requestsToday: 0 },
        };
      }

      const { data, error } = await supabaseAdmin
        .from("gemini_api_keys")
        .update(patch)
        .eq("id", id)
        .select("*")
        .single();
      if (error) return res.status(404).json({ detail: error.message || "Không tìm thấy API Key." });
      return res.status(200).json({ ok: true, key: formatKeyPublic(data) });
    } catch (err) {
      return res.status(500).json({ detail: err.message || "Không thể cập nhật API Key." });
    }
  }

  if (req.method === "DELETE") {
    try {
      const { error } = await supabaseAdmin.from("gemini_api_keys").delete().eq("id", id);
      if (error) return res.status(500).json({ detail: error.message });
      return res.status(200).json({ ok: true, deleted: true });
    } catch (err) {
      return res.status(500).json({ detail: err.message || "Không thể xóa API Key." });
    }
  }

  return res.status(405).json({ detail: "Method not allowed" });
}
