import {
  extractBearer,
  getSupabaseClients,
  readJsonBody,
  verifyAdminToken,
} from "../_lib/supabase.mjs";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ detail: "Method not allowed" });
  }
  try {
    const body = await readJsonBody(req);
    let accessToken = String(body.accessToken || extractBearer(req) || "").trim();
    let refreshToken = String(body.refreshToken || "").trim();
    let expiresAt = null;
    const touchLogin = Boolean(body.touchLogin);

    let check = accessToken
      ? await verifyAdminToken(accessToken, { touchLogin })
      : { ok: false, status: 401, code: "NO_TOKEN" };

    if (!check.ok && check.status === 401 && refreshToken) {
      const { supabasePublic } = getSupabaseClients();
      const { data: refData, error: refErr } = await supabasePublic.auth.refreshSession({
        refresh_token: refreshToken,
      });
      if (!refErr && refData?.session) {
        accessToken = refData.session.access_token;
        refreshToken = refData.session.refresh_token;
        expiresAt = refData.session.expires_at;
        check = await verifyAdminToken(accessToken, { touchLogin });
      }
    }

    if (!check.ok) {
      return res.status(check.status || 401).json({
        ok: false,
        code: check.code,
        detail: check.detail,
      });
    }

    return res.status(200).json({
      ok: true,
      accessToken,
      refreshToken: refreshToken || undefined,
      expiresAt,
      user: check.profile,
    });
  } catch (err) {
    console.error("[Admin Portal Verify]", err);
    return res.status(500).json({ detail: err.message || "Lỗi xác thực phiên đăng nhập." });
  }
}
