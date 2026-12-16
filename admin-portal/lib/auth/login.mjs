import {
  EMAIL_RE,
  findAppUserByEmail,
  getSupabaseClients,
  normalizeEmail,
  readJsonBody,
  verifyAdminToken,
} from "../_lib/supabase.mjs";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ detail: "Method not allowed" });
  }
  try {
    const body = await readJsonBody(req);
    const email = normalizeEmail(body.email);
    const password = String(body.password || "");
    if (!email || !EMAIL_RE.test(email) || !password) {
      return res.status(422).json({ detail: "Vui lòng nhập đúng định dạng email và mật khẩu." });
    }

    const { supabaseAdmin, supabasePublic } = getSupabaseClients();
    const { data, error } = await supabasePublic.auth.signInWithPassword({ email, password });
    if (error || !data?.session) {
      const existing = await findAppUserByEmail(supabaseAdmin, email);
      if (existing && !existing.is_active) {
        return res.status(403).json({ detail: "Tài khoản này đã bị khóa." });
      }
      if (!existing) {
        return res.status(403).json({ detail: "Tài khoản chưa được cấp quyền truy cập." });
      }
      return res.status(401).json({ detail: "Email hoặc mật khẩu không chính xác." });
    }

    const check = await verifyAdminToken(data.session.access_token, { touchLogin: true });
    if (!check.ok) {
      return res.status(check.status || 403).json({ code: check.code, detail: check.detail });
    }

    return res.status(200).json({
      ok: true,
      accessToken: data.session.access_token,
      refreshToken: data.session.refresh_token,
      expiresAt: data.session.expires_at,
      user: check.profile,
    });
  } catch (err) {
    console.error("[Admin Portal Login]", err);
    return res.status(500).json({ detail: err.message || "Không thể đăng nhập lúc này." });
  }
}
