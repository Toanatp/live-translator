import authConfig from "../lib/auth/config.mjs";
import authLogin from "../lib/auth/login.mjs";
import authVerify from "../lib/auth/verify.mjs";
import authForgot from "../lib/auth/forgot-password.mjs";
import authChangePw from "../lib/auth/change-password.mjs";
import adminUsersIndex from "../lib/admin/users/index.mjs";
import adminUsersId from "../lib/admin/users/[id].mjs";
import adminUsersResetPw from "../lib/admin/users/[id]/reset-password.mjs";
import adminKeysIndex from "../lib/admin/keys/index.mjs";
import adminKeysId from "../lib/admin/keys/[id].mjs";
import adminKeysProbe from "../lib/admin/keys/[id]/probe.mjs";
import keysLease from "../lib/keys/lease.mjs";
import keysReport from "../lib/keys/report.mjs";
import adminKbHandler from "../lib/admin/kb/index.mjs";
import kbSyncHandler from "../lib/kb/sync.mjs";

export default async function handler(req, res) {
  const urlObj = new URL(req.url, `https://${req.headers.host || "localhost"}`);
  const p = urlObj.pathname.replace(/\/+$/, "");

  // Ensure req.query exists for downstream handlers
  if (!req.query || typeof req.query !== "object") {
    req.query = Object.fromEntries(urlObj.searchParams.entries());
  }

  if (p === "/api/auth/config") return authConfig(req, res);
  if (p === "/api/auth/login") return authLogin(req, res);
  if (p === "/api/auth/verify") return authVerify(req, res);
  if (p === "/api/auth/forgot-password") return authForgot(req, res);
  if (p === "/api/auth/change-password") return authChangePw(req, res);

  if (p === "/api/admin/users") return adminUsersIndex(req, res);
  const mUserReset = p.match(/^\/api\/admin\/users\/([^/]+)\/reset-password$/);
  if (mUserReset) {
    req.query.id = decodeURIComponent(mUserReset[1]);
    return adminUsersResetPw(req, res);
  }
  const mUserId = p.match(/^\/api\/admin\/users\/([^/]+)$/);
  if (mUserId) {
    req.query.id = decodeURIComponent(mUserId[1]);
    return adminUsersId(req, res);
  }

  if (p === "/api/admin/keys") return adminKeysIndex(req, res);
  const mKeyProbe = p.match(/^\/api\/admin\/keys\/([^/]+)\/probe$/);
  if (mKeyProbe) {
    req.query.id = decodeURIComponent(mKeyProbe[1]);
    return adminKeysProbe(req, res);
  }
  const mKeyId = p.match(/^\/api\/admin\/keys\/([^/]+)$/);
  if (mKeyId) {
    req.query.id = decodeURIComponent(mKeyId[1]);
    return adminKeysId(req, res);
  }

  if (p === "/api/keys/lease") return keysLease(req, res);
  if (p === "/api/keys/report") return keysReport(req, res);

  if (p === "/api/kb/sync") return kbSyncHandler(req, res);
  if (p === "/api/admin/kb" || p.startsWith("/api/admin/kb/")) {
    const sub = p.slice("/api/admin/kb".length);
    return adminKbHandler(req, res, sub);
  }

  return res.status(404).json({ detail: `Unknown API route: ${p}` });
}
