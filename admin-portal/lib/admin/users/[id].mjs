import {
  extractBearer,
  findAppUserById,
  formatProfile,
  normalizePlatforms,
  readJsonBody,
  verifyAdminToken,
} from "../../_lib/supabase.mjs";

export default async function handler(req, res) {
  const check = await verifyAdminToken(extractBearer(req));
  if (!check.ok) {
    return res.status(check.status || 401).json({ code: check.code, detail: check.detail });
  }
  const { supabaseAdmin, profile: me } = check;
  const targetId = String(req.query?.id || "").trim();
  if (!targetId) {
    return res.status(400).json({ detail: "Thiếu mã người dùng." });
  }

  const target = await findAppUserById(supabaseAdmin, targetId);
  if (!target) {
    return res.status(404).json({ detail: "Không tìm thấy người dùng." });
  }

  if (req.method === "PATCH") {
    try {
      const body = await readJsonBody(req);
      const nextRole = body.role !== undefined ? (body.role === "admin" ? "admin" : "staff") : target.role;
      const nextActive = body.isActive !== undefined ? Boolean(body.isActive) : target.is_active;

      if (me && me.id === target.id) {
        if (!nextActive) {
          return res.status(400).json({ detail: "Không thể tự khóa tài khoản đang đăng nhập." });
        }
        if (nextRole !== "admin") {
          return res.status(400).json({ detail: "Không thể tự hạ quyền Quản trị viên của chính mình." });
        }
      }

      if (target.role === "admin" && target.is_active && (!nextActive || nextRole !== "admin")) {
        const { count } = await supabaseAdmin
          .from("app_users")
          .select("id", { count: "exact", head: true })
          .eq("role", "admin")
          .eq("is_active", true);
        if ((count || 0) <= 1) {
          return res.status(400).json({ detail: "Hệ thống phải có ít nhất 1 Quản trị viên đang hoạt động." });
        }
      }

      const patch = { role: nextRole, is_active: nextActive };
      if (body.fullName !== undefined) patch.full_name = String(body.fullName || "").trim();
      if (body.notes !== undefined) patch.notes = String(body.notes || "").trim();
      if (body.branch !== undefined) patch.branch = String(body.branch || "").trim();
      if (body.canCustomKb !== undefined) patch.can_custom_kb = Boolean(body.canCustomKb);
      if (body.allowedPlatforms !== undefined) patch.allowed_platforms = normalizePlatforms(body.allowedPlatforms);

      const { data: updated, error } = await supabaseAdmin
        .from("app_users")
        .update(patch)
        .eq("id", targetId)
        .select("*")
        .single();
      if (error) return res.status(500).json({ detail: error.message });

      if (target.auth_user_id && body.fullName !== undefined) {
        try {
          await supabaseAdmin.auth.admin.updateUserById(target.auth_user_id, {
            user_metadata: { full_name: patch.full_name },
          });
        } catch {
          // ignore
        }
      }

      return res.status(200).json({ ok: true, user: formatProfile(updated) });
    } catch (err) {
      return res.status(500).json({ detail: err.message || "Không thể cập nhật người dùng." });
    }
  }

  if (req.method === "DELETE") {
    try {
      if (me && me.id === target.id) {
        return res.status(400).json({ detail: "Không thể tự xóa tài khoản đang đăng nhập." });
      }
      if (target.role === "admin" && target.is_active) {
        const { count } = await supabaseAdmin
          .from("app_users")
          .select("id", { count: "exact", head: true })
          .eq("role", "admin")
          .eq("is_active", true);
        if ((count || 0) <= 1) {
          return res.status(400).json({ detail: "Không thể xóa Quản trị viên duy nhất của hệ thống." });
        }
      }

      const { error: delErr } = await supabaseAdmin.from("app_users").delete().eq("id", targetId);
      if (delErr) return res.status(500).json({ detail: delErr.message });

      if (target.auth_user_id) {
        try {
          await supabaseAdmin.auth.admin.deleteUser(target.auth_user_id);
        } catch {
          // ignore
        }
      }

      return res.status(200).json({ ok: true, deleted: true, email: target.email });
    } catch (err) {
      return res.status(500).json({ detail: err.message || "Không thể xóa người dùng." });
    }
  }

  return res.status(405).json({ detail: "Method not allowed" });
}
