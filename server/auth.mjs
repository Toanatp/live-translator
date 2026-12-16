/**
 * Client-side Supabase Authentication Guard for Live Translator (Web, Electron Desktop, Capacitor Mobile).
 * Runs purely on SUPABASE_URL + SUPABASE_ANON_KEY + Supabase RLS (`public.app_users` + `touch_my_login()` RPC).
 * Zero SUPABASE_SERVICE_ROLE_KEY is ever required on employee devices — all user administration
 * lives securely in the standalone Vercel Admin Portal.
 */

import fs from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import dotenv from "dotenv";
import express from "express";
import { ROOT_DIR } from "./config-store.mjs";

const rootEnvPath = path.join(ROOT_DIR, ".env");
if (fs.existsSync(rootEnvPath)) {
  dotenv.config({ path: rootEnvPath, override: false });
}

const VALID_PLATFORMS = new Set(["web", "desktop", "mobile"]);
const PLATFORM_LABELS = {
  web: "Trình duyệt Web",
  desktop: "Ứng dụng Desktop",
  mobile: "Ứng dụng Mobile",
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/i;

function normalizeEmail(raw) {
  return String(raw || "").trim().toLowerCase();
}

function detectPlatformFromReq(req, fallback = "web") {
  const header = String(req?.headers?.["x-client-platform"] || "").trim().toLowerCase();
  if (VALID_PLATFORMS.has(header)) return header;
  const query = String(req?.query?.platform || "").trim().toLowerCase();
  if (VALID_PLATFORMS.has(query)) return query;
  return VALID_PLATFORMS.has(fallback) ? fallback : "web";
}

export function extractBearerToken(req, urlObj = null) {
  const auth = String(req?.headers?.authorization || "").trim();
  if (auth.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  if (req?.query && typeof req.query.token === "string" && req.query.token.trim()) {
    return req.query.token.trim();
  }
  if (urlObj && urlObj.searchParams) {
    const q = (urlObj.searchParams.get("token") || "").trim();
    if (q) return q;
  }
  return "";
}

function formatProfile(row, authUser = null) {
  if (!row) return null;
  const meta = authUser?.user_metadata || {};
  return {
    id: row.id,
    authUserId: row.auth_user_id || authUser?.id || null,
    email: row.email,
    fullName: row.full_name || meta.full_name || meta.name || "",
    avatarUrl: meta.avatar_url || meta.picture || "",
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
  };
}

function getSafeRedirectUrl(req, explicit) {
  const raw = String(explicit || "").trim();
  if (
    raw &&
    (raw.startsWith("http://") ||
      raw.startsWith("https://") ||
      raw.startsWith("livetranslator://") ||
      raw.startsWith("com.livetranslator.app://"))
  ) {
    return raw;
  }
  const origin = String(req?.headers?.origin || "").trim();
  if (origin && (origin.startsWith("http://") || origin.startsWith("https://"))) {
    return `${origin}/`;
  }
  const host = req?.headers?.host || "localhost:8000";
  return `http://${host}/`;
}

export function createAuthSystem(options = {}) {
  const supabaseUrl = String(options.supabaseUrl ?? process.env.SUPABASE_URL ?? "").trim();
  const supabaseAnonKey = String(options.supabaseAnonKey ?? process.env.SUPABASE_ANON_KEY ?? "").trim();
  const adminPortalUrl = String(options.adminPortalUrl ?? process.env.ADMIN_PORTAL_URL ?? "").trim();

  const envFlag = String(process.env.AUTH_ENABLED ?? "").trim().toLowerCase();
  let enabled = false;
  if (options.authEnabled === false) {
    enabled = false;
  } else if (options.authEnabled === true) {
    enabled = Boolean(supabaseUrl && supabaseAnonKey);
  } else {
    enabled = envFlag !== "false" && Boolean(supabaseUrl && supabaseAnonKey);
  }

  const baseClientOpts = {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
  };

  const supabasePublic = enabled ? createClient(supabaseUrl, supabaseAnonKey, baseClientOpts) : null;

  function createUserScopedClient(accessToken) {
    return createClient(supabaseUrl, supabaseAnonKey, {
      ...baseClientOpts,
      global: {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      },
    });
  }

  // Short-lived verification cache (10s) so lock/revoke changes from the Vercel Admin Portal
  // take effect almost immediately without hammering Supabase on every static API request.
  const verifyCache = new Map();
  const CACHE_TTL_MS = 10_000;

  function invalidateCache(token = null) {
    if (token) verifyCache.delete(token);
    else verifyCache.clear();
  }

  async function verifyAccessToken(
    accessToken,
    { platform = "web", touchLogin = false, skipCache = false } = {}
  ) {
    if (!enabled) {
      return {
        ok: true,
        authUser: { id: "local-dev", email: "local@dev" },
        profile: {
          id: "local-dev",
          authUserId: "local-dev",
          email: "local@dev",
          fullName: "Local Dev",
          role: "admin",
          isActive: true,
          allowedPlatforms: ["web", "desktop", "mobile"],
        },
      };
    }

    const token = String(accessToken || "").trim();
    if (!token) {
      return {
        ok: false,
        status: 401,
        code: "NO_TOKEN",
        detail: "Vui lòng đăng nhập để sử dụng Live Translator.",
      };
    }

    const cacheKey = `${token}::${platform}`;
    if (!skipCache && !touchLogin) {
      const cached = verifyCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.result;
      }
    }

    const userClient = createUserScopedClient(token);
    const { data: userData, error: userErr } = await userClient.auth.getUser(token);
    if (userErr || !userData?.user) {
      return {
        ok: false,
        status: 401,
        code: "INVALID_TOKEN",
        detail: "Phiên đăng nhập đã hết hạn hoặc không hợp lệ. Vui lòng đăng nhập lại.",
      };
    }

    const authUser = userData.user;
    const email = normalizeEmail(authUser.email);

    let row = null;
    if (touchLogin) {
      const { data: rpcRow } = await userClient.rpc("touch_my_login");
      if (rpcRow && rpcRow.id) {
        row = rpcRow;
      }
    }

    if (!row) {
      const { data: rows, error: rowErr } = await userClient
        .from("app_users")
        .select("*")
        .limit(1);
      if (rowErr) {
        return {
          ok: false,
          status: 500,
          code: "DB_ERROR",
          detail: "Không thể kiểm tra quyền truy cập tài khoản.",
        };
      }
      row = rows && rows[0] ? rows[0] : null;
    }

    if (!row) {
      return {
        ok: false,
        status: 403,
        code: "NOT_AUTHORIZED",
        detail: `Tài khoản ${email || ""} chưa có trong danh sách được cấp quyền truy cập. Vui lòng liên hệ Quản trị viên để được cấp quyền.`,
      };
    }

    if (!row.is_active) {
      return {
        ok: false,
        status: 403,
        code: "ACCOUNT_DISABLED",
        detail: "Tài khoản của bạn đã bị khóa hoặc thu hồi quyền truy cập. Vui lòng liên hệ Quản trị viên.",
      };
    }

    const allowed =
      Array.isArray(row.allowed_platforms) && row.allowed_platforms.length
        ? row.allowed_platforms
        : ["web", "desktop", "mobile"];
    if (row.role !== "admin" && !allowed.includes(platform)) {
      return {
        ok: false,
        status: 403,
        code: "PLATFORM_NOT_ALLOWED",
        detail: `Tài khoản chưa được cấp quyền đăng nhập trên ${PLATFORM_LABELS[platform] || platform}. Vui lòng liên hệ Quản trị viên.`,
      };
    }

    const result = {
      ok: true,
      authUser,
      profile: formatProfile(row, authUser),
    };

    verifyCache.set(cacheKey, {
      expiresAt: Date.now() + CACHE_TTL_MS,
      result,
    });
    if (verifyCache.size > 500) {
      const oldestKey = verifyCache.keys().next().value;
      if (oldestKey) verifyCache.delete(oldestKey);
    }

    return result;
  }

  async function requireAuth(req, res, next) {
    if (!enabled) return next();
    const token = extractBearerToken(req);
    const platform = detectPlatformFromReq(req);
    const check = await verifyAccessToken(token, { platform });
    if (!check.ok) {
      return res.status(check.status || 401).json({
        code: check.code,
        detail: check.detail,
      });
    }
    req.authUser = check.authUser;
    req.appUser = check.profile;
    req.accessToken = token;
    return next();
  }

  async function verifyWebSocketUpgrade(req, urlObj) {
    if (!enabled) return { ok: true };
    const token = extractBearerToken(req, urlObj);
    const platform = VALID_PLATFORMS.has(String(urlObj?.searchParams?.get("platform") || "").toLowerCase())
      ? String(urlObj.searchParams.get("platform")).toLowerCase()
      : detectPlatformFromReq(req);
    return verifyAccessToken(token, { platform });
  }

  // --- Public & Session Auth Router (/api/auth) ---
  const authRouter = express.Router();

  authRouter.get("/config", (_req, res) => {
    res.json({
      enabled,
      supabaseUrl: enabled ? supabaseUrl : "",
      supabaseAnonKey: enabled ? supabaseAnonKey : "",
      googleEnabled: enabled,
      adminPortalUrl,
    });
  });

  authRouter.post("/login", async (req, res) => {
    if (!enabled) {
      return res.status(400).json({ detail: "Hệ thống đăng nhập chưa được bật." });
    }
    const email = normalizeEmail(req.body?.email);
    const password = String(req.body?.password || "");
    const platform = detectPlatformFromReq(req);

    if (!email || !EMAIL_RE.test(email) || !password) {
      return res.status(422).json({ detail: "Vui lòng nhập đúng định dạng email và mật khẩu." });
    }

    try {
      const { data, error } = await supabasePublic.auth.signInWithPassword({ email, password });
      if (error || !data?.session) {
        return res.status(401).json({
          code: "INVALID_CREDENTIALS",
          detail: "Email hoặc mật khẩu không chính xác, hoặc tài khoản chưa được cấp quyền.",
        });
      }

      const check = await verifyAccessToken(data.session.access_token, {
        platform,
        touchLogin: true,
        skipCache: true,
      });
      if (!check.ok) {
        return res.status(check.status || 403).json({
          code: check.code,
          detail: check.detail,
        });
      }

      return res.json({
        ok: true,
        accessToken: data.session.access_token,
        refreshToken: data.session.refresh_token,
        expiresAt: data.session.expires_at,
        user: check.profile,
      });
    } catch (err) {
      console.error("[Auth Login] error:", err);
      return res.status(500).json({ detail: "Không thể đăng nhập lúc này. Vui lòng thử lại." });
    }
  });

  authRouter.post("/verify", async (req, res) => {
    if (!enabled) {
      return res.json({ ok: true, enabled: false, user: null });
    }
    const platform = detectPlatformFromReq(req);
    let accessToken = String(req.body?.accessToken || extractBearerToken(req) || "").trim();
    let refreshToken = String(req.body?.refreshToken || "").trim();
    let expiresAt = null;
    const touchLogin = Boolean(req.body?.touchLogin);

    try {
      let check = accessToken
        ? await verifyAccessToken(accessToken, {
            platform,
            touchLogin,
            skipCache: touchLogin,
          })
        : { ok: false, status: 401, code: "NO_TOKEN" };

      if (!check.ok && check.status === 401 && refreshToken) {
        const { data: refData, error: refErr } = await supabasePublic.auth.refreshSession({
          refresh_token: refreshToken,
        });
        if (!refErr && refData?.session) {
          accessToken = refData.session.access_token;
          refreshToken = refData.session.refresh_token;
          expiresAt = refData.session.expires_at;
          check = await verifyAccessToken(accessToken, {
            platform,
            touchLogin,
            skipCache: true,
          });
        }
      }

      if (!check.ok) {
        return res.status(check.status || 401).json({
          ok: false,
          code: check.code,
          detail: check.detail,
        });
      }

      return res.json({
        ok: true,
        accessToken,
        refreshToken: refreshToken || undefined,
        expiresAt,
        user: check.profile,
      });
    } catch (err) {
      console.error("[Auth Verify] error:", err);
      return res.status(500).json({ detail: "Lỗi kiểm tra phiên đăng nhập." });
    }
  });

  authRouter.post("/refresh", async (req, res) => {
    if (!enabled) return res.json({ ok: true, enabled: false });
    const refreshToken = String(req.body?.refreshToken || "").trim();
    const platform = detectPlatformFromReq(req);
    if (!refreshToken) {
      return res.status(400).json({ detail: "Thiếu refresh token." });
    }
    try {
      const { data, error } = await supabasePublic.auth.refreshSession({
        refresh_token: refreshToken,
      });
      if (error || !data?.session) {
        return res.status(401).json({
          code: "REFRESH_FAILED",
          detail: "Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.",
        });
      }
      const check = await verifyAccessToken(data.session.access_token, {
        platform,
        skipCache: true,
      });
      if (!check.ok) {
        return res.status(check.status || 403).json({
          code: check.code,
          detail: check.detail,
        });
      }
      return res.json({
        ok: true,
        accessToken: data.session.access_token,
        refreshToken: data.session.refresh_token,
        expiresAt: data.session.expires_at,
        user: check.profile,
      });
    } catch (err) {
      console.error("[Auth Refresh] error:", err);
      return res.status(500).json({ detail: "Không thể làm mới phiên đăng nhập." });
    }
  });

  authRouter.post("/logout", (_req, res) => {
    invalidateCache();
    res.json({ ok: true });
  });

  authRouter.post("/forgot-password", async (req, res) => {
    if (!enabled) {
      return res.status(400).json({ detail: "Hệ thống đăng nhập chưa được bật." });
    }
    const email = normalizeEmail(req.body?.email);
    if (!email || !EMAIL_RE.test(email)) {
      return res.status(422).json({ detail: "Vui lòng nhập địa chỉ email hợp lệ." });
    }
    try {
      const redirectTo = getSafeRedirectUrl(req, req.body?.redirectTo);
      const { error } = await supabasePublic.auth.resetPasswordForEmail(email, { redirectTo });
      if (error) {
        return res.status(429).json({
          detail:
            error.message && error.message.toLowerCase().includes("rate")
              ? "Supabase đang giới hạn tần suất gửi email. Vui lòng liên hệ Quản trị viên đặt lại mật khẩu giúp bạn."
              : error.message || "Không thể gửi email đặt lại mật khẩu.",
        });
      }
      return res.json({
        ok: true,
        message: `Nếu email ${email} đã được cấp quyền trong hệ thống, liên kết đặt lại mật khẩu đã được gửi tới hộp thư của bạn.`,
      });
    } catch (err) {
      console.error("[Auth Forgot Password] error:", err);
      return res.status(500).json({ detail: "Không thể xử lý yêu cầu đặt lại mật khẩu." });
    }
  });

  authRouter.post("/change-password", requireAuth, async (req, res) => {
    if (!enabled) return res.status(400).json({ detail: "Hệ thống đăng nhập chưa được bật." });
    const newPassword = String(req.body?.newPassword || "");
    if (newPassword.length < 6) {
      return res.status(422).json({ detail: "Mật khẩu mới cần ít nhất 6 ký tự." });
    }
    try {
      const userClient = createUserScopedClient(req.accessToken);
      // Set session context so auth.updateUser works with the caller's own JWT (no service_role needed)
      const refreshToken = String(req.body?.refreshToken || "").trim();
      if (refreshToken) {
        await userClient.auth.setSession({
          access_token: req.accessToken,
          refresh_token: refreshToken,
        });
      }
      const { error } = await userClient.auth.updateUser({ password: newPassword });
      if (error) {
        return res.status(400).json({ detail: error.message || "Không thể đổi mật khẩu." });
      }
      invalidateCache();
      return res.json({ ok: true, message: "Đổi mật khẩu thành công!" });
    } catch (err) {
      console.error("[Auth Change Password] error:", err);
      return res.status(500).json({ detail: "Không thể đổi mật khẩu lúc này." });
    }
  });

  return {
    enabled,
    supabasePublic,
    requireAuth,
    verifyAccessToken,
    verifyWebSocketUpgrade,
    invalidateCache,
    authRouter,
  };
}
