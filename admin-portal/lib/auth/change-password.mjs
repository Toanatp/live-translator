import {
  extractBearer,
  readJsonBody,
  verifyAdminToken,
} from "../_lib/supabase.mjs";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ detail: "Method not allowed" });
  }
  try {
    const check = await verifyAdminToken(extractBearer(req));
    if (!check.ok) {
      return res.status(check.status || 401).json({ code: check.code, detail: check.detail });
    }
    const body = await readJsonBody(req);
    const newPassword = String(body.newPassword || "");
    if (newPassword.length < 6) {
      return res.status(422).json({ detail: "Mật khẩu mới cần ít nhất 6 ký tự." });
    }
    const { error } = await check.supabaseAdmin.auth.admin.updateUserById(check.authUser.id, {
      password: newPassword,
      email_confirm: true,
    });
    if (error) return res.status(400).json({ detail: error.message });
    return res.status(200).json({ ok: true, message: "Đổi mật khẩu thành công!" });
  } catch (err) {
    console.error("[Admin Portal Change PW]", err);
    return res.status(500).json({ detail: "Không thể đổi mật khẩu lúc này." });
  }
}
