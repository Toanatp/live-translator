/**
 * Idempotent CLI script to create or promote an Admin account in Supabase Auth + public.app_users.
 * Usage: node scripts/seed-admin.mjs <email> <password> [fullName]
 */
import fs from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import dotenv from "dotenv";
import { ROOT_DIR } from "../server/config-store.mjs";

const envPath = path.join(ROOT_DIR, ".env");
if (fs.existsSync(envPath)) dotenv.config({ path: envPath, override: false });

const supabaseUrl = String(process.env.SUPABASE_URL || "").trim();
const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
if (!supabaseUrl || !serviceKey) {
  console.error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env");
  process.exit(1);
}

const supabaseAdmin = createClient(supabaseUrl, serviceKey, {
  auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
});

const email = String(process.argv[2] || "admin@baohanhone.com").trim().toLowerCase();
const password = String(process.argv[3] || "Admin@123456");
const fullName = String(process.argv[4] || "Quản trị viên Bảo Hành One").trim();

async function run() {
  const { data: listData, error: listErr } = await supabaseAdmin.auth.admin.listUsers({
    page: 1,
    perPage: 200,
  });
  if (listErr) throw new Error(listErr.message);

  let authUser = (listData?.users || []).find((u) => String(u.email || "").toLowerCase() === email);
  if (authUser) {
    const { data: upd, error: updErr } = await supabaseAdmin.auth.admin.updateUserById(authUser.id, {
      password,
      email_confirm: true,
      user_metadata: { ...(authUser.user_metadata || {}), full_name: fullName },
    });
    if (updErr) throw new Error(updErr.message);
    authUser = upd.user;
  } else {
    const { data: created, error: createErr } = await supabaseAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name: fullName },
    });
    if (createErr || !created?.user) {
      throw new Error(createErr?.message || "Failed to create auth user");
    }
    authUser = created.user;
  }

  const { data: existingRows } = await supabaseAdmin
    .from("app_users")
    .select("*")
    .ilike("email", email)
    .limit(1);

  if (existingRows && existingRows[0]) {
    const { error: uErr } = await supabaseAdmin
      .from("app_users")
      .update({
        auth_user_id: authUser.id,
        full_name: fullName,
        role: "admin",
        is_active: true,
        allowed_platforms: ["web", "desktop", "mobile"],
      })
      .eq("id", existingRows[0].id);
    if (uErr) throw new Error(uErr.message);
    console.log(`[Seed Admin] Updated existing admin: ${email}`);
  } else {
    const { error: iErr } = await supabaseAdmin.from("app_users").insert({
      auth_user_id: authUser.id,
      email,
      full_name: fullName,
      role: "admin",
      is_active: true,
      allowed_platforms: ["web", "desktop", "mobile"],
      notes: "Tài khoản quản trị khởi tạo",
      created_by: "system-seed",
    });
    if (iErr) throw new Error(iErr.message);
    console.log(`[Seed Admin] Created new admin: ${email}`);
  }
}

run().catch((err) => {
  console.error("[Seed Admin] Failed:", err);
  process.exit(1);
});
