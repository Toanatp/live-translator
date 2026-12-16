import {
  EMAIL_RE,
  extractBearer,
  findAppUserByEmail,
  findAuthUserByEmail,
  formatProfile,
  normalizeEmail,
  normalizePlatforms,
  randomStrongPassword,
  readJsonBody,
  verifyAdminToken,
} from "../../_lib/supabase.mjs";

export default async function handler(req, res) {
  const check = await verifyAdminToken(extractBearer(req));
  if (!check.ok) {
    return res.status(check.status || 401).json({ code: check.code, detail: check.detail });
  }
  const { supabaseAdmin, profile: me } = check;

  if (req.method === "GET") {
    try {
      const { data: rows, error } = await supabaseAdmin
        .from("app_users")
        .select("*")
        .order("created_at", { ascending: false });
      if (error) return res.status(500).json({ detail: error.message });

      const all = (rows || []).map((r) => formatProfile(r));
      const stats = {
        total: all.length,
        active: all.filter((u) => u.isActive).length,
        locked: all.filter((u) => !u.isActive).length,
        admins: all.filter((u) => u.role === "admin").length,
        staff: all.filter((u) => u.role !== "admin").length,
      };
      return res.status(200).json({ users: all, stats });
    } catch (err) {
      return res.status(500).json({ detail: err.message || "Không thể tải danh sách người dùng." });
    }
  }

  if (req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const email = normalizeEmail(body.email);
      const fullName = String(body.fullName || "").trim();
      const role = body.role === "admin" ? "admin" : "staff";
      const isActive = body.isActive !== false;
      const allowedPlatforms = normalizePlatforms(body.allowedPlatforms);
      const branch = String(body.branch || "").trim();
      const canCustomKb = body.canCustomKb !== false;
      const notes = String(body.notes || "").trim();
      const googleOnly = Boolean(body.googleOnly);
      const rawPassword = String(body.password || "");

      if (!email || !EMAIL_RE.test(email)) {
        return res.status(422).json({ detail: "Vui lòng nhập địa chỉ email hợp lệ." });
      }
      if (!googleOnly && rawPassword && rawPassword.length < 6) {
        return res.status(422).json({ detail: "Mật khẩu phải có ít nhất 6 ký tự." });
      }
      if (!googleOnly && !rawPassword) {
        return res.status(422).json({
          detail: "Vui lòng nhập mật khẩu (tối thiểu 6 ký tự) hoặc chọn Chỉ đăng nhập Google.",
        });
      }

      const existingRow = await findAppUserByEmail(supabaseAdmin, email);
      if (existingRow) {
        return res.status(409).json({ detail: `Email ${email} đã tồn tại trong hệ thống.` });
      }

      const effectivePassword = googleOnly ? randomStrongPassword() : rawPassword;
      let authUser = await findAuthUserByEmail(supabaseAdmin, email);

      if (authUser) {
        const updatePayload = {
          email_confirm: true,
          user_metadata: {
            ...(authUser.user_metadata || {}),
            full_name: fullName || authUser.user_metadata?.full_name || "",
          },
        };
        if (!googleOnly && rawPassword) updatePayload.password = rawPassword;
        const { data: upd, error: updErr } = await supabaseAdmin.auth.admin.updateUserById(
          authUser.id,
          updatePayload
        );
        if (updErr) return res.status(400).json({ detail: updErr.message });
        authUser = upd.user;
      } else {
        const { data: createdAuth, error: createErr } = await supabaseAdmin.auth.admin.createUser({
          email,
          password: effectivePassword,
          email_confirm: true,
          user_metadata: { full_name: fullName },
        });
        if (createErr || !createdAuth?.user) {
          return res.status(400).json({ detail: createErr?.message || "Không thể tạo tài khoản Auth." });
        }
        authUser = createdAuth.user;
      }

      const { data: inserted, error: insertErr } = await supabaseAdmin
        .from("app_users")
        .insert({
          auth_user_id: authUser.id,
          email,
          full_name: fullName,
          role,
          is_active: isActive,
          allowed_platforms: allowedPlatforms,
          branch,
          can_custom_kb: canCustomKb,
          notes,
          created_by: me?.email || "",
        })
        .select("*")
        .single();
      if (insertErr) return res.status(500).json({ detail: insertErr.message });

      return res.status(201).json({
        ok: true,
        user: formatProfile(inserted, authUser),
        message: googleOnly
          ? `Đã cấp quyền Google cho ${email}.`
          : `Đã tạo tài khoản ${email} thành công.`,
      });
    } catch (err) {
      return res.status(500).json({ detail: err.message || "Không thể tạo người dùng mới." });
    }
  }

  return res.status(405).json({ detail: "Method not allowed" });
}
