import {
  EMAIL_RE,
  findAppUserByEmail,
  getOriginRedirect,
  getSupabaseClients,
  normalizeEmail,
  readJsonBody,
} from "../_lib/supabase.mjs";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ detail: "Method not allowed" });
  }
  try {
    const body = await readJsonBody(req);
    const email = normalizeEmail(body.email);
    if (!email || !EMAIL_RE.test(email)) {
      return res.status(422).json({ detail: "Vui lòng nhập địa chỉ email hợp lệ." });
    }
    const { supabaseAdmin, supabasePublic } = getSupabaseClients();
    const existing = await findAppUserByEmail(supabaseAdmin, email);
    if (!existing) {
      return res.status(403).json({ detail: "Email này chưa có trong danh sách được cấp quyền." });
    }
    if (!existing.is_active) {
      return res.status(403).json({ detail: "Tài khoản này đang bị khóa." });
    }
    const redirectTo = getOriginRedirect(req, body.redirectTo);
    const { error } = await supabasePublic.auth.resetPasswordForEmail(email, { redirectTo });
    if (error) {
      return res.status(429).json({
        detail:
          error.message && error.message.toLowerCase().includes("rate")
            ? "Supabase đang giới hạn tần suất gửi email. Vui lòng thử lại sau."
            : error.message || "Không thể gửi email đặt lại mật khẩu.",
      });
    }
    return res.status(200).json({
      ok: true,
      message: `Đã gửi liên kết đặt lại mật khẩu tới ${email}. Vui lòng kiểm tra hộp thư (kể cả Spam).`,
    });
  } catch (err) {
    console.error("[Admin Portal Forgot]", err);
    return res.status(500).json({ detail: "Không thể xử lý yêu cầu." });
  }
}
