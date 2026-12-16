import {
  extractBearer,
  findAppUserById,
  findAuthUserByEmail,
  getOriginRedirect,
  getSupabaseClients,
  readJsonBody,
  verifyAdminToken,
} from "../../../_lib/supabase.mjs";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ detail: "Method not allowed" });
  }
  const check = await verifyAdminToken(extractBearer(req));
  if (!check.ok) {
    return res.status(check.status || 401).json({ code: check.code, detail: check.detail });
  }
  const { supabaseAdmin } = check;
  const targetId = String(req.query?.id || "").trim();
  const target = await findAppUserById(supabaseAdmin, targetId);
  if (!target) {
    return res.status(404).json({ detail: "Không tìm thấy người dùng." });
  }

  try {
    const body = await readJsonBody(req);
    const mode = String(body.mode || "direct").trim().toLowerCase();

    if (mode === "direct") {
      const newPassword = String(body.newPassword || "");
      if (newPassword.length < 6) {
        return res.status(422).json({ detail: "Mật khẩu mới phải có ít nhất 6 ký tự." });
      }
      let authUserId = target.auth_user_id;
      if (!authUserId) {
        const existingAuth = await findAuthUserByEmail(supabaseAdmin, target.email);
        if (existingAuth) {
          authUserId = existingAuth.id;
        } else {
          const { data: created, error: cErr } = await supabaseAdmin.auth.admin.createUser({
            email: target.email,
            password: newPassword,
            email_confirm: true,
            user_metadata: { full_name: target.full_name || "" },
          });
          if (cErr || !created?.user) {
            return res.status(400).json({ detail: cErr?.message || "Không thể tạo tài khoản Auth." });
          }
          authUserId = created.user.id;
        }
        await supabaseAdmin.from("app_users").update({ auth_user_id: authUserId }).eq("id", target.id);
      }

      const { error: uErr } = await supabaseAdmin.auth.admin.updateUserById(authUserId, {
        password: newPassword,
        email_confirm: true,
      });
      if (uErr) return res.status(400).json({ detail: uErr.message });

      return res.status(200).json({
        ok: true,
        mode: "direct",
        message: `Đã đặt mật khẩu mới cho ${target.email}.`,
      });
    }

    const redirectTo = getOriginRedirect(req, body.redirectTo);
    let recoveryLink = "";
    try {
      const { data: linkData } = await supabaseAdmin.auth.admin.generateLink({
        type: "recovery",
        email: target.email,
        options: { redirectTo },
      });
      recoveryLink = linkData?.properties?.action_link || "";
    } catch {
      // ignore
    }

    let emailSent = false;
    let emailNote = "";
    if (mode === "email") {
      const { supabasePublic } = getSupabaseClients();
      const { error: mailErr } = await supabasePublic.auth.resetPasswordForEmail(target.email, {
        redirectTo,
      });
      if (!mailErr) emailSent = true;
      else emailNote = mailErr.message || "";
    }

    return res.status(200).json({
      ok: true,
      mode,
      emailSent,
      recoveryLink,
      message: emailSent
        ? `Đã gửi email đặt lại mật khẩu tới ${target.email}.`
        : recoveryLink
          ? `Đã tạo liên kết đặt lại mật khẩu cho ${target.email} (sao chép gửi trực tiếp cho nhân viên).`
          : emailNote || "Không thể gửi email đặt lại mật khẩu.",
    });
  } catch (err) {
    return res.status(500).json({ detail: err.message || "Lỗi đặt lại mật khẩu." });
  }
}
