import assert from "node:assert/strict";
import test from "node:test";
import WebSocket from "ws";
import { createLiveTranslatorServer } from "../server/server.mjs";

const ADMIN_PORTAL_URL = process.env.ADMIN_PORTAL_URL || "https://live-translator-admin.vercel.app";
const ADMIN_EMAIL = "admin@baohanhone.com";
const ADMIN_PASS = "Admin@123456";

let srv;
let baseUrl;
let wsBase;

test.before(async () => {
  srv = createLiveTranslatorServer({ dbPath: ":memory:", authEnabled: true });
  const { port } = await srv.start(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${port}`;
  wsBase = `ws://127.0.0.1:${port}`;
});

test.after(async () => {
  await srv.stop();
});

test("Decoupled Architecture E2E: Vercel Admin Portal + Anon-Key Live Translator Client Auth", async () => {
  assert.equal(srv.auth.enabled, true);

  // 1. Live Translator client app rejects unauthenticated API & WS calls
  const unauthConv = await fetch(`${baseUrl}/api/conversations`);
  assert.equal(unauthConv.status, 401);

  const wsRejectStatus = await new Promise((resolve) => {
    const ws = new WebSocket(`${wsBase}/ws/u1/s1?source=vi&target=en`);
    ws.on("unexpected-response", (_req, res) => resolve(res.statusCode));
    ws.on("open", () => { ws.close(); resolve(200); });
    ws.on("error", () => {});
  });
  assert.equal(wsRejectStatus, 401);

  // 2. Vercel Admin Portal is live and logs in Admin
  const portalCfg = await (await fetch(`${ADMIN_PORTAL_URL}/api/auth/config`)).json();
  assert.equal(portalCfg.enabled, true);

  const adminLoginResp = await fetch(`${ADMIN_PORTAL_URL}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASS }),
  });
  assert.equal(adminLoginResp.status, 200);
  const adminLogin = await adminLoginResp.json();
  assert.equal(adminLogin.ok, true);
  assert.equal(adminLogin.user.role, "admin");
  const adminHeaders = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${adminLogin.accessToken}`,
  };

  // 3. Admin creates a temporary staff user on Vercel Admin Portal (web + desktop only)
  const testEmail = `vercel.e2e.${Date.now()}@baohanhone.com`;
  let createdId = null;
  try {
    const createResp = await fetch(`${ADMIN_PORTAL_URL}/api/admin/users`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        email: testEmail,
        fullName: "Nhân viên E2E Vercel",
        password: "StaffInit@123",
        role: "staff",
        isActive: true,
        allowedPlatforms: ["web", "desktop"],
      }),
    });
    assert.equal(createResp.status, 201);
    const created = await createResp.json();
    createdId = created.user.id;

    // 4. Staff CANNOT log into Vercel Admin Portal (403 NOT_ADMIN)
    const staffPortalDeny = await fetch(`${ADMIN_PORTAL_URL}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: testEmail, password: "StaffInit@123" }),
    });
    assert.equal(staffPortalDeny.status, 403);

    // 5. Staff CANNOT log into Live Translator on Mobile (403 PLATFORM_NOT_ALLOWED)
    const mobileDeny = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Client-Platform": "mobile" },
      body: JSON.stringify({ email: testEmail, password: "StaffInit@123" }),
    });
    assert.equal(mobileDeny.status, 403);

    // 6. Staff CAN log into Live Translator on Desktop using Anon-key + RLS!
    const desktopLogin = await (
      await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Client-Platform": "desktop" },
        body: JSON.stringify({ email: testEmail, password: "StaffInit@123" }),
      })
    ).json();
    assert.equal(desktopLogin.ok, true);
    assert.equal(desktopLogin.user.role, "staff");

    const staffConv = await fetch(`${baseUrl}/api/conversations`, {
      headers: { Authorization: `Bearer ${desktopLogin.accessToken}`, "X-Client-Platform": "desktop" },
    });
    assert.equal(staffConv.status, 200);

    // 7. Admin resets staff password on Vercel -> staff logs in with new password on Live Translator
    const resetResp = await fetch(`${ADMIN_PORTAL_URL}/api/admin/users/${createdId}/reset-password`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ mode: "direct", newPassword: "StaffReset@456" }),
    });
    assert.equal(resetResp.status, 200);

    const newPwLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Client-Platform": "desktop" },
      body: JSON.stringify({ email: testEmail, password: "StaffReset@456" }),
    });
    assert.equal(newPwLogin.status, 200);

    // 8. Admin locks staff on Vercel -> staff cannot log in to Live Translator (403 ACCOUNT_DISABLED)
    const lockResp = await fetch(`${ADMIN_PORTAL_URL}/api/admin/users/${createdId}`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ isActive: false }),
    });
    assert.equal(lockResp.status, 200);

    const lockedLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Client-Platform": "desktop" },
      body: JSON.stringify({ email: testEmail, password: "StaffReset@456" }),
    });
    assert.equal(lockedLogin.status, 403);
  } finally {
    if (createdId) {
      await fetch(`${ADMIN_PORTAL_URL}/api/admin/users/${createdId}`, {
        method: "DELETE",
        headers: adminHeaders,
      });
    }
  }
});
