import crypto from "node:crypto";
import { createClient } from "@supabase/supabase-js";

export const VALID_PLATFORMS = new Set(["web", "desktop", "mobile"]);
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/i;

export function normalizeEmail(raw) {
  return String(raw || "").trim().toLowerCase();
}

export function normalizePlatforms(list) {
  if (!Array.isArray(list)) return ["web", "desktop", "mobile"];
  const cleaned = [
    ...new Set(
      list
        .map((p) => String(p || "").trim().toLowerCase())
        .filter((p) => VALID_PLATFORMS.has(p))
    ),
  ];
  return cleaned.length ? cleaned : ["web", "desktop", "mobile"];
}

export function randomStrongPassword() {
  return `Lt!${crypto.randomBytes(18).toString("base64url")}9a`;
}

export function getEnvConfig() {
  const supabaseUrl = String(process.env.SUPABASE_URL || "").trim();
  const supabaseAnonKey = String(process.env.SUPABASE_ANON_KEY || "").trim();
  const supabaseServiceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  return { supabaseUrl, supabaseAnonKey, supabaseServiceKey };
}

export function getSupabaseClients() {
  const { supabaseUrl, supabaseAnonKey, supabaseServiceKey } = getEnvConfig();
  if (!supabaseUrl || !supabaseAnonKey || !supabaseServiceKey) {
    throw new Error("Missing SUPABASE_URL, SUPABASE_ANON_KEY, or SUPABASE_SERVICE_ROLE_KEY env vars");
  }
  const opts = {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
  };
  return {
    supabaseAdmin: createClient(supabaseUrl, supabaseServiceKey, opts),
    supabasePublic: createClient(supabaseUrl, supabaseAnonKey, opts),
  };
}

export function formatProfile(row, authUser = null) {
  if (!row) return null;
  const meta = authUser?.user_metadata || {};
  return {
    id: row.id,
    authUserId: row.auth_user_id || authUser?.id || null,
    email: row.email,
    fullName: row.full_name || meta.full_name || meta.name || "",
    role: row.role === "admin" ? "admin" : "staff",
    isActive: Boolean(row.is_active),
    allowedPlatforms:
      Array.isArray(row.allowed_platforms) && row.allowed_platforms.length
        ? row.allowed_platforms
        : ["web", "desktop", "mobile"],
    branch: row.branch || "",
    canCustomKb: row.can_custom_kb !== false,
    notes: row.notes || "",
    lastLoginAt: row.last_login_at || null,
    createdBy: row.created_by || "",
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

export function extractBearer(req) {
  const auth = String(req?.headers?.authorization || "").trim();
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return "";
}

export async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return {};
  }
}

export async function findAppUserByEmail(supabaseAdmin, email) {
  const clean = normalizeEmail(email);
  if (!clean) return null;
  const { data, error } = await supabaseAdmin
    .from("app_users")
    .select("*")
    .ilike("email", clean)
    .limit(1);
  if (error) throw new Error(error.message);
  return data && data[0] ? data[0] : null;
}

export async function findAppUserById(supabaseAdmin, id) {
  const { data, error } = await supabaseAdmin
    .from("app_users")
    .select("*")
    .eq("id", id)
    .limit(1);
  if (error) throw new Error(error.message);
  return data && data[0] ? data[0] : null;
}

export async function findAuthUserByEmail(supabaseAdmin, email) {
  const clean = normalizeEmail(email);
  if (!clean) return null;
  let page = 1;
  while (page <= 10) {
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw new Error(error.message);
    const list = data?.users || [];
    const found = list.find((u) => normalizeEmail(u.email) === clean);
    if (found) return found;
    if (list.length < 200) break;
    page += 1;
  }
  return null;
}

export async function verifyAdminToken(accessToken, { touchLogin = false } = {}) {
  const token = String(accessToken || "").trim();
  if (!token) {
    return { ok: false, status: 401, code: "NO_TOKEN", detail: "Vui lòng đăng nhập tài khoản Quản trị viên." };
  }

  const { supabaseAdmin } = getSupabaseClients();
  const { data: userData, error: userErr } = await supabaseAdmin.auth.getUser(token);
  if (userErr || !userData?.user) {
    return { ok: false, status: 401, code: "INVALID_TOKEN", detail: "Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại." };
  }

  const authUser = userData.user;
  const email = normalizeEmail(authUser.email);

  const { data: byUid, error: uidErr } = await supabaseAdmin
    .from("app_users")
    .select("*")
    .eq("auth_user_id", authUser.id)
    .limit(1);
  if (uidErr) {
    return { ok: false, status: 500, code: "DB_ERROR", detail: uidErr.message };
  }
  let row = byUid && byUid[0] ? byUid[0] : null;
  if (!row && email) {
    row = await findAppUserByEmail(supabaseAdmin, email);
  }

  if (!row) {
    return {
      ok: false,
      status: 403,
      code: "NOT_AUTHORIZED",
      detail: `Tài khoản ${email} chưa có trong danh sách được cấp quyền truy cập.`,
    };
  }
  if (!row.is_active) {
    return {
      ok: false,
      status: 403,
      code: "ACCOUNT_DISABLED",
      detail: "Tài khoản này đã bị khóa. Vui lòng liên hệ Quản trị viên khác.",
    };
  }
  if (row.role !== "admin") {
    return {
      ok: false,
      status: 403,
      code: "NOT_ADMIN",
      detail: "Trang này chỉ dành cho tài khoản Quản trị viên (Admin). Nhân viên vui lòng đăng nhập trực tiếp trên ứng dụng Live Translator.",
    };
  }

  const patch = {};
  if (row.auth_user_id !== authUser.id) patch.auth_user_id = authUser.id;
  const metaName = String(authUser.user_metadata?.full_name || authUser.user_metadata?.name || "").trim();
  if (!row.full_name && metaName) patch.full_name = metaName;
  if (touchLogin) patch.last_login_at = new Date().toISOString();

  if (Object.keys(patch).length) {
    const { data: upd } = await supabaseAdmin
      .from("app_users")
      .update(patch)
      .eq("id", row.id)
      .select("*")
      .single();
    if (upd) row = upd;
  }

  return { ok: true, authUser, profile: formatProfile(row, authUser), supabaseAdmin };
}

export async function verifyAnyActiveUser(accessToken) {
  const token = String(accessToken || "").trim();
  if (!token) {
    return { ok: false, status: 401, code: "NO_TOKEN", detail: "Thiếu token xác thực." };
  }
  const { supabaseAdmin } = getSupabaseClients();
  const { data: userData, error: userErr } = await supabaseAdmin.auth.getUser(token);
  if (userErr || !userData?.user) {
    return { ok: false, status: 401, code: "INVALID_TOKEN", detail: "Phiên đăng nhập không hợp lệ." };
  }
  const authUser = userData.user;
  const email = normalizeEmail(authUser.email);
  const { data: byUid } = await supabaseAdmin
    .from("app_users")
    .select("*")
    .eq("auth_user_id", authUser.id)
    .limit(1);
  let row = byUid && byUid[0] ? byUid[0] : null;
  if (!row && email) row = await findAppUserByEmail(supabaseAdmin, email);
  if (!row) {
    return { ok: false, status: 403, code: "NOT_AUTHORIZED", detail: "Tài khoản chưa được cấp quyền." };
  }
  if (!row.is_active) {
    return { ok: false, status: 403, code: "ACCOUNT_DISABLED", detail: "Tài khoản đã bị khóa." };
  }
  return { ok: true, authUser, profile: formatProfile(row, authUser), supabaseAdmin };
}

export function getOriginRedirect(req, explicit) {
  const raw = String(explicit || "").trim();
  if (raw && (raw.startsWith("http://") || raw.startsWith("https://"))) {
    return raw;
  }
  const proto = String(req.headers["x-forwarded-proto"] || "https").split(",")[0].trim();
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
  return host ? `${proto}://${host}/` : "http://localhost:8000/";
}
