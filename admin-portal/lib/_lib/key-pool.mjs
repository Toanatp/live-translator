import crypto from "node:crypto";

export const CHANNELS = ["live", "text", "tts"];

function getEncryptionKey() {
  const raw = String(process.env.KEY_ENCRYPTION_SECRET || "").trim();
  if (!raw || raw.length < 32) {
    throw new Error("KEY_ENCRYPTION_SECRET is not configured on server");
  }
  if (/^[0-9a-f]{64}$/i.test(raw)) {
    return Buffer.from(raw, "hex");
  }
  return crypto.createHash("sha256").update(raw).digest();
}

export function encryptApiKey(plaintext) {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
}

export function decryptApiKey(stored) {
  const parts = String(stored || "").split(":");
  if (parts.length !== 3) throw new Error("Invalid encrypted key format");
  const key = getEncryptionKey();
  const iv = Buffer.from(parts[0], "base64");
  const tag = Buffer.from(parts[1], "base64");
  const enc = Buffer.from(parts[2], "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
}

export function maskApiKey(raw) {
  const s = String(raw || "").trim();
  if (s.length <= 10) return `${s.slice(0, 2)}••••${s.slice(-2)}`;
  return `${s.slice(0, 6)}••••${s.slice(-4)}`;
}

export function hashApiKey(raw) {
  return crypto.createHash("sha256").update(String(raw || "").trim()).digest("hex");
}

export function todayVnDate() {
  // UTC+7 date string YYYY-MM-DD
  const now = new Date(Date.now() + 7 * 3600 * 1000);
  return now.toISOString().slice(0, 10);
}

export function nextDailyResetIso(resetHourVn = 15) {
  const hourUtc = (Number(resetHourVn) - 7 + 24) % 24;
  const now = new Date();
  const target = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hourUtc, 5, 0, 0)
  );
  if (target.getTime() <= now.getTime() + 60_000) {
    target.setUTCDate(target.getUTCDate() + 1);
  }
  return target.toISOString();
}

export function normalizeModelStates(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const out = {};
  for (const ch of CHANNELS) {
    const s = src[ch] && typeof src[ch] === "object" ? src[ch] : {};
    out[ch] = {
      status: ["healthy", "cooldown", "exhausted_daily", "error"].includes(s.status)
        ? s.status
        : "healthy",
      cooldownUntil: s.cooldownUntil || null,
      lastError: s.lastError || "",
      requestsToday: Number(s.requestsToday || 0),
    };
  }
  return out;
}

export function reconcileKeyRow(row) {
  const nowMs = Date.now();
  const today = todayVnDate();
  let changed = false;
  const patch = {};

  let requestsToday = Number(row.requests_today || 0);
  let tokensToday = Number(row.tokens_today || 0);
  const modelStates = normalizeModelStates(row.model_states);

  if (row.usage_date !== today) {
    requestsToday = 0;
    tokensToday = 0;
    patch.requests_today = 0;
    patch.tokens_today = 0;
    patch.usage_date = today;
    for (const ch of CHANNELS) {
      modelStates[ch].requestsToday = 0;
    }
    changed = true;
  }

  let status = row.status || "healthy";
  let cooldownUntil = row.cooldown_until || null;
  let lastError = row.last_error || "";

  if ((status === "cooldown" || status === "exhausted_daily") && cooldownUntil) {
    const untilMs = new Date(cooldownUntil).getTime();
    if (!Number.isNaN(untilMs) && untilMs <= nowMs) {
      status = "healthy";
      cooldownUntil = null;
      lastError = "";
      patch.status = "healthy";
      patch.cooldown_until = null;
      patch.last_error = "";
      changed = true;
    }
  }

  let modelsChanged = row.usage_date !== today;
  for (const ch of CHANNELS) {
    const st = modelStates[ch];
    if ((st.status === "cooldown" || st.status === "exhausted_daily") && st.cooldownUntil) {
      const untilMs = new Date(st.cooldownUntil).getTime();
      if (!Number.isNaN(untilMs) && untilMs <= nowMs) {
        st.status = "healthy";
        st.cooldownUntil = null;
        st.lastError = "";
        modelsChanged = true;
      }
    }
  }

  if (modelsChanged) {
    patch.model_states = modelStates;
    changed = true;
  }

  // Derive top-level summary status if key is not disabled/error
  if (status !== "error") {
    const chStatuses = CHANNELS.map((c) => modelStates[c].status);
    let derived = "healthy";
    if (chStatuses.every((s) => s === "exhausted_daily")) derived = "exhausted_daily";
    else if (chStatuses.every((s) => s === "cooldown" || s === "exhausted_daily")) derived = "cooldown";
    if (derived !== status) {
      status = derived;
      patch.status = derived;
      changed = true;
    }
  }

  return {
    changed,
    patch,
    row: {
      ...row,
      status,
      cooldown_until: cooldownUntil,
      last_error: lastError,
      requests_today: requestsToday,
      tokens_today: tokensToday,
      usage_date: today,
      model_states: modelStates,
    },
  };
}

export function isKeyAvailableForChannel(row, channel = "live") {
  if (!row || !row.is_enabled) return false;
  if (row.status === "error") return false;
  const nowMs = Date.now();
  if ((row.status === "cooldown" || row.status === "exhausted_daily") && row.cooldown_until) {
    if (new Date(row.cooldown_until).getTime() > nowMs) return false;
  }
  const states = normalizeModelStates(row.model_states);
  const ch = CHANNELS.includes(channel) ? channel : "live";
  const st = states[ch];
  if (st.status === "error") return false;
  if ((st.status === "cooldown" || st.status === "exhausted_daily") && st.cooldownUntil) {
    if (new Date(st.cooldownUntil).getTime() > nowMs) return false;
  }
  return true;
}

export function selectBestKey(rows, channel = "live", strategy = "failover", excludeIds = []) {
  const excluded = new Set(Array.isArray(excludeIds) ? excludeIds : []);
  const candidates = rows.filter((r) => !excluded.has(r.id) && isKeyAvailableForChannel(r, channel));
  if (!candidates.length) return { selected: null, healthyCount: 0 };

  candidates.sort((a, b) => {
    if (strategy === "round_robin") {
      const ta = a.last_used_at ? new Date(a.last_used_at).getTime() : 0;
      const tb = b.last_used_at ? new Date(b.last_used_at).getTime() : 0;
      if (ta !== tb) return ta - tb;
      return (a.priority || 10) - (b.priority || 10);
    }
    const pa = Number(a.priority || 10);
    const pb = Number(b.priority || 10);
    if (pa !== pb) return pa - pb;
    const ra = Number(a.requests_today || 0);
    const rb = Number(b.requests_today || 0);
    if (ra !== rb) return ra - rb;
    const ta = a.last_used_at ? new Date(a.last_used_at).getTime() : 0;
    const tb = b.last_used_at ? new Date(b.last_used_at).getTime() : 0;
    return ta - tb;
  });

  return { selected: candidates[0], healthyCount: candidates.length };
}

export function formatKeyPublic(row) {
  const states = normalizeModelStates(row.model_states);
  return {
    id: row.id,
    label: row.label,
    keyMasked: row.key_masked,
    priority: Number(row.priority || 10),
    tier: row.tier === "free" ? "free" : "paid",
    isEnabled: Boolean(row.is_enabled),
    status: row.status || "healthy",
    cooldownUntil: row.cooldown_until || null,
    lastError: row.last_error || "",
    lastCheckedAt: row.last_checked_at || null,
    lastUsedAt: row.last_used_at || null,
    requestsToday: Number(row.requests_today || 0),
    tokensToday: Number(row.tokens_today || 0),
    modelStates: states,
    notes: row.notes || "",
    createdBy: row.created_by || "",
    createdAt: row.created_at || null,
  };
}

export async function getPoolSettings(supabaseAdmin) {
  const { data } = await supabaseAdmin
    .from("pool_settings")
    .select("*")
    .eq("id", "default")
    .limit(1);
  const row = data && data[0] ? data[0] : {};
  return {
    allocationStrategy: row.allocation_strategy === "round_robin" ? "round_robin" : "failover",
    rpmCooldownSeconds: Number(row.rpm_cooldown_seconds || 90),
    dailyResetHourVn: Number(row.daily_reset_hour_vn || 15),
    autoProbeEnabled: row.auto_probe_enabled !== false,
  };
}

export async function probeGeminiKey(rawApiKey) {
  const apiKey = String(rawApiKey || "").trim();
  const base = "https://generativelanguage.googleapis.com/v1beta";
  const nowIso = new Date().toISOString();

  try {
    const modelsResp = await fetch(`${base}/models?key=${encodeURIComponent(apiKey)}&pageSize=5`, {
      method: "GET",
      signal: AbortSignal.timeout(10000),
    });

    if (!modelsResp.ok) {
      const errBody = await modelsResp.json().catch(() => ({}));
      const msg = errBody?.error?.message || `HTTP ${modelsResp.status}`;
      if (modelsResp.status === 400 || modelsResp.status === 401 || modelsResp.status === 403) {
        return {
          ok: false,
          status: "error",
          detail: `API Key không hợp lệ hoặc bị chặn: ${msg}`,
          checkedAt: nowIso,
          modelStates: {
            live: { status: "error", cooldownUntil: null, lastError: msg, requestsToday: 0 },
            text: { status: "error", cooldownUntil: null, lastError: msg, requestsToday: 0 },
            tts: { status: "error", cooldownUntil: null, lastError: msg, requestsToday: 0 },
          },
        };
      }
      if (modelsResp.status === 429) {
        const until = new Date(Date.now() + 90_000).toISOString();
        return {
          ok: false,
          status: "cooldown",
          cooldownUntil: until,
          detail: `API Key đang vượt giới hạn tốc độ (429): ${msg}`,
          checkedAt: nowIso,
        };
      }
      return { ok: false, status: "error", detail: msg, checkedAt: nowIso };
    }

    // Lightweight 0-cost token count probe on text model to verify active generation access
    let textState = { status: "healthy", cooldownUntil: null, lastError: "" };
    try {
      const ctResp = await fetch(
        `${base}/models/gemini-3.1-flash-lite:countTokens?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contents: [{ parts: [{ text: "ok" }] }] }),
          signal: AbortSignal.timeout(8000),
        }
      );
      if (ctResp.status === 429) {
        textState = {
          status: "cooldown",
          cooldownUntil: new Date(Date.now() + 90_000).toISOString(),
          lastError: "429 Rate limited",
        };
      }
    } catch {
      // ignore non-fatal secondary probe timeout
    }

    return {
      ok: true,
      status: "healthy",
      cooldownUntil: null,
      detail: "API Key hợp lệ và sẵn sàng hoạt động.",
      checkedAt: nowIso,
      modelStates: {
        live: { status: "healthy", cooldownUntil: null, lastError: "" },
        text: textState,
        tts: { status: "healthy", cooldownUntil: null, lastError: "" },
      },
    };
  } catch (err) {
    return {
      ok: false,
      status: "error",
      detail: `Không thể kết nối tới Google Gemini API: ${err.message || "Timeout"}`,
      checkedAt: nowIso,
    };
  }
}
