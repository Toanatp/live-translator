import {
  CHANNELS,
  decryptApiKey,
  getPoolSettings,
  nextDailyResetIso,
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
    const keyId = String(body.keyId || "").trim();
    const channel = CHANNELS.includes(String(body.channel || "").toLowerCase())
      ? String(body.channel).toLowerCase()
      : "live";
    const event = String(body.event || "rate_limit").trim().toLowerCase();
    const errorMessage = String(body.errorMessage || "").slice(0, 300);
    const retryAfterSeconds = Number(body.retryAfterSeconds || 0);
    const tokensUsed = Math.max(0, Number(body.tokensUsed || 0));
    const excludeKeyIds = Array.isArray(body.excludeKeyIds) ? [...body.excludeKeyIds] : [];
    if (keyId && !excludeKeyIds.includes(keyId)) excludeKeyIds.push(keyId);

    const settings = await getPoolSettings(supabaseAdmin);

    if (keyId) {
      const { data: rows } = await supabaseAdmin
        .from("gemini_api_keys")
        .select("*")
        .eq("id", keyId)
        .limit(1);
      const row = rows && rows[0] ? rows[0] : null;
      if (row) {
        const states = normalizeModelStates(row.model_states);
        const nowIso = new Date().toISOString();
        const patch = { updated_at: nowIso };

        if (event === "success") {
          states[channel].status = "healthy";
          states[channel].cooldownUntil = null;
          states[channel].lastError = "";
          patch.model_states = states;
          if (tokensUsed > 0) {
            patch.tokens_today = Number(row.tokens_today || 0) + tokensUsed;
          }
        } else if (event === "invalid_key") {
          patch.status = "error";
          patch.last_error = errorMessage || "API Key không hợp lệ / bị từ chối";
          for (const ch of CHANNELS) {
            states[ch].status = "error";
            states[ch].lastError = patch.last_error;
          }
          patch.model_states = states;
        } else if (event === "daily_quota") {
          const until = nextDailyResetIso(settings.dailyResetHourVn);
          states[channel].status = "exhausted_daily";
          states[channel].cooldownUntil = until;
          states[channel].lastError = errorMessage || "Hết quota ngày (429)";
          patch.model_states = states;
          patch.last_error = `${channel.toUpperCase()}: ${states[channel].lastError}`;
          if (CHANNELS.every((c) => states[c].status === "exhausted_daily")) {
            patch.status = "exhausted_daily";
            patch.cooldown_until = until;
          }
        } else {
          // rate_limit (RPM/TPM cooldown)
          const secs = Math.max(30, Math.min(600, retryAfterSeconds || settings.rpmCooldownSeconds));
          const until = new Date(Date.now() + secs * 1000).toISOString();
          states[channel].status = "cooldown";
          states[channel].cooldownUntil = until;
          states[channel].lastError = errorMessage || `Giới hạn tốc độ 429 (chờ ${secs}s)`;
          patch.model_states = states;
          patch.last_error = `${channel.toUpperCase()}: ${states[channel].lastError}`;
          if (CHANNELS.every((c) => states[c].status !== "healthy")) {
            patch.status = "cooldown";
            patch.cooldown_until = until;
          }
        }

        await supabaseAdmin.from("gemini_api_keys").update(patch).eq("id", keyId);
      }
    }

    if (event === "success") {
      return res.status(200).json({ ok: true });
    }

    // Immediately return the next healthy fallback key in the same round-trip!
    const { data: allRows } = await supabaseAdmin.from("gemini_api_keys").select("*");
    const reconciled = (allRows || []).map((r) => reconcileKeyRow(r).row);
    const { selected, healthyCount } = selectBestKey(
      reconciled,
      channel,
      settings.allocationStrategy,
      excludeKeyIds
    );

    if (!selected) {
      return res.status(200).json({
        ok: true,
        nextKey: null,
        healthyCount: 0,
        detail: "Không còn API Key dự phòng khả dụng cho kênh này.",
      });
    }

    const nextStates = normalizeModelStates(selected.model_states);
    nextStates[channel].requestsToday = Number(nextStates[channel].requestsToday || 0) + 1;
    await supabaseAdmin
      .from("gemini_api_keys")
      .update({
        last_used_at: new Date().toISOString(),
        requests_today: Number(selected.requests_today || 0) + 1,
        model_states: nextStates,
      })
      .eq("id", selected.id);

    return res.status(200).json({
      ok: true,
      healthyCount,
      nextKey: {
        keyId: selected.id,
        label: selected.label,
        apiKey: decryptApiKey(selected.key_encrypted),
      },
    });
  } catch (err) {
    console.error("[Key Report]", err);
    return res.status(500).json({ detail: err.message || "Không thể ghi nhận trạng thái API Key." });
  }
}
